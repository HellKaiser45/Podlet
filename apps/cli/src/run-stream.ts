import type { CliEvent, CliResultRecord } from '@podlet/types';
import type { GatewayClient } from './client.ts';
import { advanceSeq, eventsUrl, MAX_RECONNECT_ATTEMPTS, parseSseChunk, reconnectPlan } from './sse.ts';

export interface StreamOutcome {
  result: CliResultRecord | null;
  finished: boolean;
  lastSeq: number;
}

export interface ConsumeOptions {
  client: GatewayClient;
  runId: string;
  since?: number;
  onEvent: (event: CliEvent) => Promise<void> | void;
  signal?: AbortSignal;
  maxReconnects?: number;
}

function isTerminalState(state: string): boolean {
  return state === 'done' || state === 'failed' || state === 'stopped';
}

function resultFromFinished(event: Extract<CliEvent, { type: 'run_finished' }>): CliResultRecord | null {
  if (event.result) return event.result;
  if ('result' in event.status && event.status.result) return event.status.result;
  return null;
}

/**
 * Follow a run's durable event stream, tracking the last seen seq so a dropped
 * SSE connection reconnects with ?since=lastSeq without replaying or losing
 * events. Retries are bounded; a terminal run state settles the wait.
 */
export async function consumeRunEvents(options: ConsumeOptions): Promise<StreamOutcome> {
  const maxReconnects = options.maxReconnects ?? MAX_RECONNECT_ATTEMPTS;
  let lastSeq = options.since ?? 0;
  let result: CliResultRecord | null = null;
  let finished = false;
  let attempt = 0;

  while (!finished) {
    if (options.signal?.aborted) break;
    try {
      const res = await fetch(eventsUrl(options.client.baseUrl, options.runId, lastSeq), {
        headers: { accept: 'text/event-stream' },
        signal: options.signal,
      });
      if (!res.ok || !res.body) {
        throw new Error(`Event stream failed with HTTP ${res.status}`);
      }
      attempt = 0;
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (!finished) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const parsed = parseSseChunk(buffer);
        buffer = parsed.rest;
        for (const event of parsed.events) {
          const advanced = advanceSeq(lastSeq, event);
          if (!advanced.accept) continue;
          lastSeq = advanced.lastSeq;
          await options.onEvent(event);
          if (event.type === 'run_finished') {
            result = resultFromFinished(event);
            finished = true;
            break;
          }
        }
      }

      if (finished) break;
      if (options.signal?.aborted) break;

      // Stream ended without run_finished: a legacy run may already be terminal.
      const run = await options.client.getRun(options.runId).catch(() => null);
      if (run && isTerminalState(run.state)) {
        result = run.result ?? null;
        finished = true;
        break;
      }

      attempt += 1;
      const plan = reconnectPlan(attempt, maxReconnects);
      if (!plan.retry) throw new Error('Event stream closed before the run finished');
      await Bun.sleep(plan.delayMs);
    } catch (err) {
      if (options.signal?.aborted) break;
      attempt += 1;
      const plan = reconnectPlan(attempt, maxReconnects);
      if (!plan.retry) throw err;
      await Bun.sleep(plan.delayMs);
    }
  }

  return { result, finished, lastSeq };
}
