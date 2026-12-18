import { ensureGateway, GatewayError } from '../client.ts';
import { formatSessionLine } from '../output.ts';
import { EXIT_GENERAL_ERROR, EXIT_OK, EXIT_USAGE } from '../exit.ts';

function stdout(text: string): void {
  process.stdout.write(text);
}
function stderr(text: string): void {
  process.stderr.write(`${text}\n`);
}

export interface SessionsFlags {
  json: boolean;
  out?: string;
  olderThan?: string;
  remote?: string;
}

export async function sessionsCommand(
  sub: string,
  positionals: string[],
  flags: SessionsFlags,
): Promise<number> {
  if (sub === 'prune' && flags.olderThan === undefined) {
    stderr('Usage error: sessions prune requires --older-than DAYS');
    return EXIT_USAGE;
  }

  let client;
  try {
    ({ client } = await ensureGateway({ remote: flags.remote }));
  } catch (err) {
    stderr(err instanceof Error ? err.message : String(err));
    return EXIT_GENERAL_ERROR;
  }

  try {
    switch (sub) {
      case 'list': {
        const sessions = await client.listSessions();
        if (flags.json) {
          stdout(JSON.stringify(sessions, null, 2) + '\n');
        } else {
          for (const session of sessions) stdout(formatSessionLine(session) + '\n');
        }
        return EXIT_OK;
      }
      case 'show': {
        const id = positionals[0];
        if (!id) {
          stderr('Usage error: sessions show requires a session id');
          return EXIT_USAGE;
        }
        const data = (await client.exportSession(id)) as {
          id: string;
          preview?: string | null;
          label?: string | null;
          createdAt?: string | null;
          history?: Array<{ role?: string; content?: unknown }>;
          runs?: Array<{ runId: string; state: string }>;
        };
        stdout(`Session ${data.id}\n`);
        if (data.label) stdout(`Label: ${data.label}\n`);
        if (data.createdAt) stdout(`Created: ${data.createdAt}\n`);
        const runs = data.runs ?? [];
        stdout(`Runs: ${runs.length}${runs.length ? ` (latest: ${runs[0].runId} ${runs[0].state})` : ''}\n`);
        const history = data.history ?? [];
        stdout(`History (${history.length} messages):\n`);
        for (const message of history) {
          const content =
            typeof message.content === 'string'
              ? message.content
              : JSON.stringify(message.content ?? null);
          stdout(`  ${message.role ?? 'unknown'}: ${content}\n`);
        }
        return EXIT_OK;
      }
      case 'export': {
        const id = positionals[0];
        if (!id) {
          stderr('Usage error: sessions export requires a session id');
          return EXIT_USAGE;
        }
        const data = await client.exportSession(id);
        const json = JSON.stringify(data, null, 2) + '\n';
        if (flags.out) {
          await Bun.write(flags.out, json);
          stderr(`Wrote ${flags.out}`);
        } else {
          stdout(json);
        }
        return EXIT_OK;
      }
      case 'prune': {
        const days = Number(flags.olderThan);
        if (!Number.isFinite(days) || days <= 0) {
          stderr(`Usage error: --older-than must be a positive number of days (got ${flags.olderThan})`);
          return EXIT_USAGE;
        }
        const cutoff = Date.now() - days * 86_400_000;
        const sessions = await client.listSessions();
        let removed = 0;
        let skipped = 0;
        let failed = 0;
        for (const session of sessions) {
          const created = session.createdAt ? new Date(session.createdAt).getTime() : NaN;
          if (!Number.isFinite(created) || created >= cutoff) continue;
          try {
            const res = await client.deleteSession(session.id);
            removed++;
            stdout(`removed ${session.id} (${res.deletedRuns} runs)\n`);
          } catch (err) {
            if (err instanceof GatewayError && err.status === 409) {
              skipped++;
              stderr(`skipped ${session.id}: ${err.message}`);
            } else {
              failed++;
              stderr(`failed to delete ${session.id}: ${err instanceof Error ? err.message : String(err)}`);
            }
          }
        }
        stderr(`prune complete: ${removed} removed, ${skipped} skipped, ${failed} failed`);
        return failed > 0 ? EXIT_GENERAL_ERROR : EXIT_OK;
      }
      default:
        stderr(`Usage error: unknown sessions subcommand: ${sub}`);
        return EXIT_USAGE;
    }
  } catch (err) {
    stderr(err instanceof Error ? err.message : String(err));
    return EXIT_GENERAL_ERROR;
  }
}
