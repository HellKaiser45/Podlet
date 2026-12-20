import { ensureGateway } from '../client.ts';
import { EXIT_GENERAL_ERROR, EXIT_OK, EXIT_USAGE } from '../exit.ts';

function stdout(text: string): void {
  process.stdout.write(text);
}
function stderr(text: string): void {
  process.stderr.write(`${text}\n`);
}

export interface AgentsFlags {
  json: boolean;
  remote?: string;
}

export async function agentsCommand(
  sub: string,
  _positionals: string[],
  flags: AgentsFlags,
): Promise<number> {
  if (sub !== 'list') {
    stderr(`Usage error: unknown agents subcommand: ${sub}`);
    return EXIT_USAGE;
  }

  try {
    const { client } = await ensureGateway({ remote: flags.remote });
    const agents = await client.listAgents();
    if (flags.json) {
      stdout(JSON.stringify(agents, null, 2) + '\n');
    } else {
      for (const [id, raw] of Object.entries(agents)) {
        const agent = raw as { name?: string; model?: string } | null;
        const name = agent?.name ?? '';
        const model = agent?.model ?? '';
        stdout(`${id}  ${name}${model ? `  (${model})` : ''}`.trimEnd() + '\n');
      }
    }
    return EXIT_OK;
  } catch (err) {
    stderr(err instanceof Error ? err.message : String(err));
    return EXIT_GENERAL_ERROR;
  }
}
