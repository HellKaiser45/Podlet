import type { ApprovalMode, CliEvent, CliResultRecord } from '@podlet/types';
import { ensureGateway, GatewayError, type GatewayClient } from '../client.ts';
import { formatEventHuman, formatEventJsonl, formatResultOutput, type OutputFormat } from '../output.ts';
import { consumeRunEvents } from '../run-stream.ts';
import { isInteractiveTTY, promptApproval } from '../interactive.ts';
import {
  EXIT_GENERAL_ERROR,
  EXIT_SIGINT,
  EXIT_TIMEOUT,
  exitCodeForResult,
} from '../exit.ts';

export interface RunCommandOptions {
  prompt: string;
  outputFormat: OutputFormat;
  approvalMode?: ApprovalMode;
  agentId?: string;
  sessionId?: string;
  continueLatest: boolean;
  timeoutSecs?: number;
  remote?: string;
  interactive: boolean;
}

function stderr(message: string): void {
  process.stderr.write(`${message}\n`);
}

export async function runCommand(options: RunCommandOptions): Promise<number> {
  let client: GatewayClient;
  try {
    ({ client } = await ensureGateway({ remote: options.remote }));
  } catch (err) {
    stderr(err instanceof Error ? err.message : String(err));
    return EXIT_GENERAL_ERROR;
  }

  let sessionId = options.sessionId;
  if (options.continueLatest) {
    try {
      const sessions = await client.listSessions();
      if (sessions.length === 0) {
        stderr('No existing sessions to continue');
        return EXIT_GENERAL_ERROR;
      }
      const sorted = [...sessions].sort(
        (a, b) => new Date(a.createdAt ?? 0).getTime() - new Date(b.createdAt ?? 0).getTime(),
      );
      sessionId = sorted[sorted.length - 1].id;
      stderr(`Continuing session ${sessionId}`);
    } catch (err) {
      stderr(err instanceof Error ? err.message : String(err));
      return EXIT_GENERAL_ERROR;
    }
  }

  let created: { runId: string; sessionId: string };
  try {
    created = await client.createRun(
      {
        prompt: options.prompt,
        agentId: options.agentId,
        sessionId,
        approvalMode: options.approvalMode,
        interactive: options.interactive,
      },
      crypto.randomUUID(),
    );
  } catch (err) {
    const message = err instanceof GatewayError ? err.message : err instanceof Error ? err.message : String(err);
    stderr(`Failed to create run: ${message}`);
    return EXIT_GENERAL_ERROR;
  }

  stderr(`run ${created.runId} session ${created.sessionId}`);

  const controller = new AbortController();
  let timedOut = false;
  let interrupted = false;
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

  if (options.timeoutSecs && options.timeoutSecs > 0) {
    timeoutTimer = setTimeout(() => {
      timedOut = true;
      void client.interrupt(created.runId).catch(() => {});
      controller.abort();
    }, options.timeoutSecs * 1000);
  }

  const onSigint = () => {
    if (interrupted) process.exit(EXIT_SIGINT);
    interrupted = true;
    stderr('\nInterrupted — sending interrupt to run…');
    void client.interrupt(created.runId).catch(() => {});
    controller.abort();
  };
  process.on('SIGINT', onSigint);

  const onEvent = async (event: CliEvent) => {
    if (options.outputFormat === 'stream-json') {
      process.stdout.write(formatEventJsonl(event));
    } else if (event.type !== 'message_delta' && event.type !== 'run_finished') {
      stderr(formatEventHuman(event));
    }

    if (event.type === 'approval_requested') {
      if (options.interactive) {
        const decision = await promptApproval(event);
        try {
          await client.postDecision(created.runId, { [event.toolCallId]: decision });
        } catch (err) {
          stderr(`Failed to submit decision: ${err instanceof Error ? err.message : String(err)}`);
        }
      } else {
        // Unattended: deny immediately, never hang. The gateway policy normally
        // resolves this before an event exists; this covers a race.
        try {
          await client.postDecision(created.runId, {
            [event.toolCallId]: { approved: false, feedback: 'no interactive approver' },
          });
        } catch {
          // Already resolved by policy / another client.
        }
      }
    }
  };

  let result: CliResultRecord | null = null;
  try {
    const outcome = await consumeRunEvents({
      client,
      runId: created.runId,
      onEvent,
      signal: controller.signal,
    });
    result = outcome.result;
    if (!outcome.finished && !controller.signal.aborted) {
      const run = await client.getRun(created.runId).catch(() => null);
      result = run?.result ?? result;
    }
  } catch (err) {
    if (!controller.signal.aborted) {
      stderr(`Event stream error: ${err instanceof Error ? err.message : String(err)}`);
    }
  } finally {
    if (timeoutTimer) clearTimeout(timeoutTimer);
    process.off('SIGINT', onSigint);
  }

  if (interrupted) return EXIT_SIGINT;
  if (timedOut) {
    stderr('Run timed out');
    return EXIT_TIMEOUT;
  }

  if (!result) {
    stderr('Run ended without a result record');
    return EXIT_GENERAL_ERROR;
  }

  if (options.outputFormat !== 'stream-json') {
    process.stdout.write(formatResultOutput(result, options.outputFormat === 'json' ? 'json' : 'text'));
  }

  return exitCodeForResult(result);
}

export function resolveApprovalMode(
  flag: string | undefined,
  isTTY: boolean,
): { approvalMode: ApprovalMode | undefined; interactive: boolean } | { error: string } {
  const valid: ApprovalMode[] = ['ask', 'auto-safe', 'auto-all', 'deny-all'];
  if (flag !== undefined && !valid.includes(flag as ApprovalMode)) {
    return { error: `Invalid --approval-mode: ${flag} (expected ask|auto-safe|auto-all|deny-all)` };
  }
  // No flag: leave it unset so the gateway's configured mode is authoritative.
  const approvalMode = flag as ApprovalMode | undefined;
  const interactive = isTTY && (approvalMode === undefined || approvalMode === 'ask');
  return { approvalMode, interactive };
}

export { isInteractiveTTY };
