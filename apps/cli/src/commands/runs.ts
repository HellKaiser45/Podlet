import type { CliEvent } from '@podlet/types';
import { ensureGateway, GatewayError, type GatewayClient } from '../client.ts';
import { formatEventHuman, formatRunLine } from '../output.ts';
import { consumeRunEvents } from '../run-stream.ts';
import { isInteractiveTTY, promptApproval } from '../interactive.ts';
import { EXIT_GENERAL_ERROR, EXIT_OK, EXIT_SIGINT, EXIT_USAGE, exitCodeForResult } from '../exit.ts';

function stdout(text: string): void {
  process.stdout.write(text);
}
function stderr(text: string): void {
  process.stderr.write(`${text}\n`);
}

export interface RunsFlags {
  session?: string;
  json: boolean;
  remote?: string;
}

export async function runsCommand(
  sub: string,
  positionals: string[],
  flags: RunsFlags,
): Promise<number> {
  let client: GatewayClient;
  try {
    ({ client } = await ensureGateway({ remote: flags.remote }));
  } catch (err) {
    stderr(err instanceof Error ? err.message : String(err));
    return EXIT_GENERAL_ERROR;
  }

  try {
    switch (sub) {
      case 'list': {
        const runs = await client.listRuns(flags.session);
        if (flags.json) {
          stdout(JSON.stringify(runs, null, 2) + '\n');
        } else {
          for (const run of runs) stdout(formatRunLine(run) + '\n');
        }
        return EXIT_OK;
      }
      case 'show': {
        const id = positionals[0];
        if (!id) {
          stderr('Usage error: runs show requires a run id');
          return EXIT_USAGE;
        }
        const run = await client.getRun(id);
        if (flags.json) {
          stdout(JSON.stringify(run, null, 2) + '\n');
        } else {
          stdout(formatRunLine(run) + '\n');
          if (run.result) stdout(`result: ${run.result.result ?? ''}\n`);
          if (run.error) stdout(`error: ${run.error}\n`);
        }
        return EXIT_OK;
      }
      case 'attach': {
        const id = positionals[0];
        if (!id) {
          stderr('Usage error: runs attach requires a run id');
          return EXIT_USAGE;
        }
        return await attachCommand(client, id);
      }
      default:
        stderr(`Usage error: unknown runs subcommand: ${sub}`);
        return EXIT_USAGE;
    }
  } catch (err) {
    stderr(err instanceof Error ? err.message : String(err));
    return EXIT_GENERAL_ERROR;
  }
}

async function attachCommand(client: GatewayClient, runId: string): Promise<number> {
  try {
    await client.getRun(runId);
  } catch (err) {
    if (err instanceof GatewayError) {
      stderr(err.message);
      return err.status === 404 ? EXIT_USAGE : EXIT_GENERAL_ERROR;
    }
    stderr(err instanceof Error ? err.message : String(err));
    return EXIT_GENERAL_ERROR;
  }

  const interactive = isInteractiveTTY();
  let interrupted = false;
  const onSigint = () => {
    interrupted = true;
    process.exit(EXIT_SIGINT);
  };
  process.on('SIGINT', onSigint);

  const onEvent = async (event: CliEvent) => {
    stderr(formatEventHuman(event));
    if (event.type === 'approval_requested') {
      if (interactive) {
        const decision = await promptApproval(event);
        try {
          await client.postDecision(runId, { [event.toolCallId]: decision });
        } catch (err) {
          stderr(`Failed to submit decision: ${err instanceof Error ? err.message : String(err)}`);
        }
      } else {
        try {
          await client.postDecision(runId, {
            [event.toolCallId]: { approved: false, feedback: 'no interactive approver' },
          });
        } catch {
          // Already resolved.
        }
      }
    }
  };

  try {
    const outcome = await consumeRunEvents({ client, runId, onEvent });
    if (interrupted) return EXIT_SIGINT;
    if (outcome.result) return exitCodeForResult(outcome.result);
    return EXIT_OK;
  } catch (err) {
    stderr(err instanceof Error ? err.message : String(err));
    return EXIT_GENERAL_ERROR;
  } finally {
    process.off('SIGINT', onSigint);
  }
}
