import { describe, test, expect, afterAll } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { VirtualFileSystem } from '../../system/sandbox';
import { probeLandlock } from '../../system/landlock';
import { CoreToolsManager } from './core_tools';

// ShellTool refuses to run when Landlock is unavailable on the host; skip the
// behavioural assertions there rather than failing on an unsupported kernel.
const landlockAvailable = probeLandlock().applied;

const tmpRoot = await mkdtemp(join(import.meta.dir, '.shell-test-'));
const vfs = new VirtualFileSystem(tmpRoot, 'run-1');
await vfs.ensureRunRoot();
const manager = new CoreToolsManager(vfs);

afterAll(async () => {
  await rm(tmpRoot, { recursive: true, force: true });
});

async function runShell(
  command: string,
  options: { timeout?: number; signal?: AbortSignal } = {},
): Promise<any> {
  const msg = await manager.execute(
    'execute_shell',
    'call-1',
    { command, working_directory: '.', timeout: options.timeout },
    options.signal,
  );
  return JSON.parse(msg.content as string);
}

describe('ShellTool bounded termination', () => {
  test('normal short command returns full stdout/stderr and exit code', async () => {
    if (!landlockAvailable) return;

    const result = await runShell(`printf 'out\\n'; printf 'err\\n' >&2; exit 3`);

    expect(result.exitCode).toBe(3);
    expect(result.stdout).toBe('out\n');
    expect(result.stderr).toBe('err\n');
    expect(result.timedOut).toBe(false);
    expect(result.success).toBe(false);
  });

  test('timeout resolves despite a background child holding stdout/stderr', async () => {
    if (!landlockAvailable) return;

    // The background child ignores SIGTERM and inherits the pipes; it will
    // outlive the timeout by design. execute() must still resolve on a bounded
    // timeline via the grace deadline.
    const command = `(trap '' TERM; exec sleep 5) & echo started; sleep 5`;
    const started = Date.now();
    const result = await runShell(command, { timeout: 1 });
    const elapsed = Date.now() - started;

    expect(result.timedOut).toBe(true);
    expect(result.stdout).toContain('started');
    expect(elapsed).toBeLessThan(8000);
  }, 15000);

  test('cancellation resolves despite a background child holding stdout/stderr', async () => {
    if (!landlockAvailable) return;

    const controller = new AbortController();
    const command = `(trap '' TERM; exec sleep 5) & echo started; sleep 5`;
    setTimeout(() => controller.abort(), 500);

    const started = Date.now();
    const result = await runShell(command, { signal: controller.signal });
    const elapsed = Date.now() - started;

    expect(result.cancelled).toBe(true);
    expect(result.stdout).toContain('started');
    expect(elapsed).toBeLessThan(8000);
  }, 15000);
});
