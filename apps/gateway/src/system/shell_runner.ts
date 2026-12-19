import { $ } from 'bun';

// Child runner for ShellTool: reads one JSON request on stdin, runs the
// already translated command through Bun Shell in the requested real cwd, and
// lets Bun Shell stream output live to this process's stdout/stderr (non-quiet
// mode). The parent keeps its own streaming capture, timeout and process-group
// handling; this script only owns the ExitCode.
const input = JSON.parse(await Bun.stdin.text()) as { command: string; cwd: string };

try {
  const result = await ($`${{ raw: input.command } as any}` as any).cwd(input.cwd).nothrow();
  process.exit(result.exitCode ?? 1);
} catch (err) {
  console.error(String((err as Error)?.message ?? err));
  process.exit(2);
}
