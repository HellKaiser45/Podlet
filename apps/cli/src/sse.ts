import type { CliEvent } from '@podlet/types';

export interface SseParseResult {
  events: CliEvent[];
  rest: string;
}

/**
 * Split an accumulated SSE buffer into complete data frames. Comments and
 * heartbeats (`: heartbeat`) carry no data and are dropped; malformed JSON
 * frames are skipped rather than aborting the stream.
 */
export function parseSseChunk(buffer: string): SseParseResult {
  const events: CliEvent[] = [];
  const normalized = buffer.replace(/\r\n/g, '\n');
  const frames = normalized.split('\n\n');
  const rest = frames.pop() ?? '';

  for (const frame of frames) {
    const dataLines = frame
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart());
    if (dataLines.length === 0) continue;
    try {
      events.push(JSON.parse(dataLines.join('\n')) as CliEvent);
    } catch {
      // A frame that is not valid JSON cannot be acted on; keep reading.
    }
  }

  return { events, rest };
}

export function eventsUrl(baseUrl: string, runId: string, since: number): string {
  const base = baseUrl.replace(/\/+$/, '');
  return `${base}/v1/runs/${encodeURIComponent(runId)}/events?since=${since}`;
}

/** Accept an event only if its seq advances the cursor; dedupes replay overlap. */
export function advanceSeq(lastSeq: number, event: CliEvent): { accept: boolean; lastSeq: number } {
  if (event.seq <= lastSeq) return { accept: false, lastSeq };
  return { accept: true, lastSeq: event.seq };
}

export const MAX_RECONNECT_ATTEMPTS = 5;

/** Bounded exponential backoff for reconnects: attempt 1 is the first retry. */
export function reconnectPlan(attempt: number, maxAttempts: number = MAX_RECONNECT_ATTEMPTS): { retry: boolean; delayMs: number } {
  if (attempt > maxAttempts) return { retry: false, delayMs: 0 };
  const delayMs = Math.min(250 * 2 ** (attempt - 1), 5000);
  return { retry: true, delayMs };
}
