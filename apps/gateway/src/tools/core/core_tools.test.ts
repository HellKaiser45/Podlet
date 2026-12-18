import { describe, test, expect, afterAll } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { VirtualFileSystem } from '../../system/sandbox';
import { checkShellCommand } from '../../system/shell_guard';
import { CoreToolsManager } from './core_tools';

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

describe('ShellTool execution', () => {
  test('normal short command returns full stdout/stderr and exit code', async () => {
    const result = await runShell(`printf 'out\n'; printf 'err\n' >&2; exit 3`);

    expect(result.exitCode).toBe(3);
    expect(result.stdout).toBe('out\n');
    expect(result.stderr).toBe('err\n');
    expect(result.timedOut).toBe(false);
    expect(result.success).toBe(false);
  });

  test('echo hello runs and returns stdout', async () => {
    const result = await runShell('echo hello');

    expect(result.success).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe('hello');
  });

  test('pwd output is sanitized', async () => {
    const result = await runShell('pwd');

    expect(result.success).toBe(true);
    expect(result.stdout.trim()).toBe('.');
    expect(result.stdout).not.toContain(tmpRoot);
  });

  test('guard-blocked command returns blocked:{rule} without spawning', async () => {
    const marker = vfs.resolveVirtual('artifacts/should-not-exist.txt');
    const result = await runShell(`touch artifacts/should-not-exist.txt && cat /etc/passwd`);

    expect(result.blocked).toBeDefined();
    expect(typeof result.blocked.rule).toBe('string');
    expect(result.exitCode).toBeNull();
    expect(await Bun.file(marker).exists()).toBe(false);
  });
});

describe('ShellTool bounded termination', () => {
  test('timeout resolves despite a background child holding stdout/stderr', async () => {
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

describe('shell guard rules', () => {
  const ctx = { runRoot: vfs.runRoot };
  const blocked = (command: string) => checkShellCommand(command, ctx);

  test('absolute POSIX paths outside the run root are blocked', () => {
    expect(blocked('cat /etc/passwd')?.rule).toBe('absolute-path');
    expect(blocked('ls /usr/bin')?.rule).toBe('absolute-path');
  });

  test('home references are blocked', () => {
    expect(blocked('cat ~/.bashrc')?.rule).toBe('home-reference');
    expect(blocked('cat $HOME/.ssh/id_rsa')?.rule).toBe('home-reference');
    expect(blocked('cat ${HOME}/secret')?.rule).toBe('home-reference');
    expect(blocked('cat %USERPROFILE%/secret')?.rule).toBe('home-reference');
    expect(blocked('cat %HOME%/secret')?.rule).toBe('home-reference');
  });

  test('Windows absolute, UNC and drive-change paths are blocked', () => {
    expect(blocked('type C:\\Windows\\System32\\config')?.rule).toBe('windows-path');
    expect(blocked('ls C:/Windows')?.rule).toBe('windows-path');
    expect(blocked('cat \\\\server\\share\\file')?.rule).toBe('windows-path');
    expect(blocked('cd D:')?.rule).toBe('cd-outside');
  });

  test('parent traversal escaping the run root is blocked', () => {
    expect(blocked('cd ..')?.rule).toBe('cd-outside');
    expect(blocked('cat ../../etc/passwd')?.rule).toBe('parent-traversal');
    expect(blocked('cat foo/../../bar')?.rule).toBe('parent-traversal');
  });

  test('redirections and write commands outside artifacts/ are blocked', () => {
    expect(blocked('echo hi > /tmp/out')?.rule).toBe('write-outside');
    expect(blocked('echo hi > out.txt')?.rule).toBe('write-outside');
    expect(blocked('echo hi > workspace/out.txt')?.rule).toBe('write-outside');
    expect(blocked('echo hi >> ../out.txt')?.rule).toBe('write-outside');
    expect(blocked('echo hi 2> /tmp/err')?.rule).toBe('write-outside');
    expect(blocked('tee /tmp/out')?.rule).toBe('absolute-path');
    expect(blocked('tee out.txt')?.rule).toBe('write-outside-cmd');
    expect(blocked('cp artifacts/a workspace/b')?.rule).toBe('write-outside-cmd');
    expect(blocked('mv artifacts/a workspace/b')?.rule).toBe('write-outside-cmd');
    expect(blocked('dd if=artifacts/a of=workspace/b')?.rule).toBe('write-outside-cmd');
    expect(blocked('rm workspace/foo')?.rule).toBe('write-outside-cmd');
    expect(blocked('mkdir workspace/dir')?.rule).toBe('write-outside-cmd');
    expect(blocked('chmod 755 workspace/foo')?.rule).toBe('write-outside-cmd');
  });

  test('reads inside the run root are allowed', () => {
    expect(blocked('cat workspace/foo')).toBeNull();
    expect(blocked('ls artifacts')).toBeNull();
    expect(blocked('git status')).toBeNull();
  });

  test('writes into artifacts/ are allowed', () => {
    expect(blocked('echo hi > artifacts/out.txt')).toBeNull();
    expect(blocked('echo hi >> artifacts/out.txt')).toBeNull();
    expect(blocked('tee artifacts/out.txt')).toBeNull();
    expect(blocked('cp workspace/foo artifacts/foo')).toBeNull();
    expect(blocked('mkdir -p artifacts/sub')).toBeNull();
    expect(blocked('rm artifacts/old.txt')).toBeNull();
  });
});
