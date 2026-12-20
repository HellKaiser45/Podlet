import type { CliEvent, CliResultRecord } from '@podlet/types';

export type OutputFormat = 'text' | 'json' | 'stream-json';

export const OUTPUT_FORMATS: readonly OutputFormat[] = ['text', 'json', 'stream-json'];

export function isOutputFormat(value: string): value is OutputFormat {
  return (OUTPUT_FORMATS as readonly string[]).includes(value);
}

/** Final-result rendering for text and json modes (stream-json emits events). */
export function formatResultOutput(result: CliResultRecord, format: 'text' | 'json'): string {
  if (format === 'json') return JSON.stringify(result) + '\n';
  return (result.result ?? '') + '\n';
}

/** One CliEvent as a single NDJSON line. */
export function formatEventJsonl(event: CliEvent): string {
  return JSON.stringify(event) + '\n';
}

/** Human-readable one-line rendering of an event for attach/progress logs. */
export function formatEventHuman(event: CliEvent): string {
  switch (event.type) {
    case 'run_started':
      return `[run] started (agent ${event.agentId})`;
    case 'message_delta':
      return `[assistant] ${event.delta}`;
    case 'tool_started':
      return `[tool] ${event.toolName} started (${event.toolCallId})`;
    case 'tool_finished':
      return `[tool] ${event.toolName ?? event.toolCallId} finished${event.isError ? ' (error)' : ''}`;
    case 'approval_requested':
      return `[approval] ${event.toolName ?? event.toolCallId}: ${event.description ?? 'approval requested'}`;
    case 'approval_resolved':
      return `[approval] ${event.toolCallId}: ${event.decision}`;
    case 'run_finished': {
      const summary = event.result?.result ?? event.status.state;
      return `[run] finished: ${event.status.state}${summary ? ` — ${summary}` : ''}`;
    }
    case 'error':
      return `[error] ${event.message}`;
  }
}

export interface SessionView {
  id: string;
  preview: string | null;
  label: string | null;
  createdAt: string | null;
  state: string | null;
  waitingFor: string | null;
  latestRunId: string | null;
}

export function formatSessionLine(session: SessionView): string {
  const state = session.state ?? 'none';
  const preview = session.preview ?? session.label ?? '';
  const created = session.createdAt ?? '';
  return `${session.id}  ${state}  ${created}  ${preview}`.trimEnd();
}

export interface RunView {
  runId: string;
  sessionId: string;
  agentId: string;
  state: string;
  startedAt?: string | null;
  endedAt?: string | null;
  numTurns?: number;
  source?: string;
  result?: CliResultRecord;
  error?: string;
}

export function formatRunLine(run: RunView): string {
  const parts = [run.runId, run.state, run.agentId, run.sessionId];
  if (run.startedAt) parts.push(run.startedAt);
  return parts.join('  ');
}
