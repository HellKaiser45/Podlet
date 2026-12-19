import { describe, test, expect, afterAll } from 'bun:test';
import { mkdtemp, rm, mkdir, readdir, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { VirtualFileSystem } from '../../system/sandbox';
import { analyzeShell } from '../../system/shell_guard';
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
  options: { cwd?: string; timeout?: number; signal?: AbortSignal } = {},
): Promise<any> {
  const msg = await manager.execute(
    'execute_shell',
    'call-1',
    { command, cwd: options.cwd ?? 'artifacts/', timeout: options.timeout },
    options.signal,
  );
  return JSON.parse(msg.content as string);
}

async function exists(vpath: string): Promise<boolean> {
  return Bun.file(vfs.resolveVirtual(vpath)).exists();
}

describe('ShellTool execution', () => {
  test('normal short command returns full stdout/stderr and exit code', async () => {
    const result = await runShell(`printf 'out\\n'; printf 'err\\n' >&2; exit 3`);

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

  test('pwd prints the virtual cwd and leaks no physical path', async () => {
    const result = await runShell('pwd');

    expect(result.success).toBe(true);
    expect(result.stdout.trim()).toBe('artifacts');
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

  test('empty command returns a normal error without spawning', async () => {
    const result = await runShell('   ');

    expect(result.blocked).toBeUndefined();
    expect(result.success).toBe(false);
    expect(result.exitCode).toBeNull();
  });
});

describe('ShellTool cwd and path translation e2e', () => {
  test('mkdir -p a/$(date +%F) creates the dated directory', async () => {
    const result = await runShell('mkdir -p a/$(date +%F)');
    expect(result.success).toBe(true);

    const names = await readdir(vfs.resolveVirtual('artifacts/a'));
    expect(names.some(name => /^\d{4}-\d{2}-\d{2}$/.test(name))).toBe(true);
  });

  test('cp -r trades/_template trades/IDEA_$(date -u +%Y) creates the dated copy', async () => {
    await mkdir(vfs.resolveVirtual('artifacts/trades/_template'), { recursive: true });
    await Bun.write(vfs.resolveVirtual('artifacts/trades/_template/file.txt'), 'template');

    const result = await runShell('cp -r trades/_template trades/IDEA_$(date -u +%Y)');
    expect(result.success).toBe(true);

    const names = await readdir(vfs.resolveVirtual('artifacts/trades'));
    expect(names.some(name => /^IDEA_\d{4}$/.test(name))).toBe(true);
  });

  test('echo hi > out.txt writes artifacts/out.txt', async () => {
    const result = await runShell('echo hi > out.txt');
    expect(result.success).toBe(true);
    expect(await Bun.file(vfs.resolveVirtual('artifacts/out.txt')).text()).toBe('hi\n');
  });

  test('pwd prints the virtual subdirectory cwd', async () => {
    await mkdir(vfs.resolveVirtual('artifacts/trades'), { recursive: true });
    const result = await runShell('pwd', { cwd: 'artifacts/trades' });
    expect(result.success).toBe(true);
    expect(result.stdout.trim()).toBe('artifacts/trades');
  });

  test('echo $TMPDIR is sanitized to artifacts', async () => {
    const result = await runShell('echo $TMPDIR');
    expect(result.success).toBe(true);
    expect(result.stdout.trim()).toBe('artifacts');
  });

  test('cat "artifacts/my file.txt" works with spaces', async () => {
    await Bun.write(vfs.resolveVirtual('artifacts/my file.txt'), 'spaced');
    const result = await runShell('cat "artifacts/my file.txt"');
    expect(result.success).toBe(true);
    expect(result.stdout).toBe('spaced');
  });

  test('ls artifacts/glob/*.png expands the glob through the translator', async () => {
    await mkdir(vfs.resolveVirtual('artifacts/glob'), { recursive: true });
    await Bun.write(vfs.resolveVirtual('artifacts/glob/a.png'), 'a');
    await Bun.write(vfs.resolveVirtual('artifacts/glob/b.png'), 'b');

    const result = await runShell('ls artifacts/glob/*.png');
    expect(result.success).toBe(true);
    expect(result.stdout).toContain('artifacts/glob/a.png');
    expect(result.stdout).toContain('artifacts/glob/b.png');
  });

  test('bash -c body is parsed and translated', async () => {
    await Bun.write(vfs.resolveVirtual('artifacts/bash-x'), 'inner');
    const result = await runShell('bash -c "cat artifacts/bash-x"');
    expect(result.success).toBe(true);
    expect(result.stdout).toBe('inner');
  });

  test('sort -o translates a flag=path output target', async () => {
    await Bun.write(vfs.resolveVirtual('artifacts/in.txt'), 'b\na\n');
    const result = await runShell('sort -o artifacts/sorted.txt artifacts/in.txt');
    expect(result.success).toBe(true);
    const sorted = await Bun.file(vfs.resolveVirtual('artifacts/sorted.txt')).text();
    expect(sorted.trim().split('\n')).toEqual(['a', 'b']);
  });

  test('a symlink escaping the artifacts root is blocked as symlink-escape', async () => {
    try {
      await symlink(vfs.resolveVirtual('workspace'), vfs.resolveVirtual('artifacts/symescape'));
    } catch { /* already created */ }
    const result = await runShell('cat artifacts/symescape/x');
    expect(result.blocked?.rule).toBe('symlink-escape');
    expect(result.exitCode).toBeNull();
  });

  test('invalid cwd values are blocked and nothing spawns', async () => {
    const marker = vfs.resolveVirtual('artifacts/should-not-spawn.txt');
    const cases: Array<Record<string, unknown>> = [
      { command: 'touch artifacts/should-not-spawn.txt', timeout: 5 },
      { command: 'touch artifacts/should-not-spawn.txt', cwd: 'skills/', timeout: 5 },
      { command: 'touch artifacts/should-not-spawn.txt', cwd: 'artifacts/../x', timeout: 5 },
      { command: 'touch artifacts/should-not-spawn.txt', cwd: '.', timeout: 5 },
    ];
    for (const args of cases) {
      const msg = await manager.execute('execute_shell', 'call-1', args);
      const result = JSON.parse(msg.content as string);
      expect(result.blocked?.rule).toBe('invalid-cwd');
      expect(result.exitCode).toBeNull();
    }
    expect(await Bun.file(marker).exists()).toBe(false);
  });

  test('cd artifacts/foo && touch file from workspace is allowed', async () => {
    await mkdir(vfs.resolveVirtual('artifacts/foo'), { recursive: true });
    const result = await runShell('cd artifacts/foo && touch file', { cwd: 'workspace/' });
    expect(result.success).toBe(true);
    expect(await exists('artifacts/foo/file')).toBe(true);
  });

  test('cd artifacts/missing; touch file from workspace is blocked', async () => {
    const result = await runShell('cd artifacts/missing; touch file', { cwd: 'workspace/' });
    expect(result.blocked?.rule).toBe('write-outside-cmd');
    expect(result.exitCode).toBeNull();
  });

  test.skipIf(!Bun.which('python3'))('python3 -c creates a cwd-relative artifacts/out.txt', async () => {
    const result = await runShell(`python3 -c "open('py-out.txt','w').write('py')"`);
    expect(result.success).toBe(true);
    expect(await Bun.file(vfs.resolveVirtual('artifacts/py-out.txt')).text()).toBe('py');
  });
});

describe('ShellTool bounded termination', () => {
  test('timeout resolves despite a background child holding stdout/stderr', async () => {
    // The background child ignores SIGTERM and inherits the pipes; it will
    // outlive the timeout by design. execute() must still resolve on a bounded
    // timeline via the grace deadline.
    await Bun.write(
      vfs.resolveVirtual('artifacts/hold.sh'),
      `(trap '' TERM; exec sleep 5) & echo started; sleep 5`,
    );
    const started = Date.now();
    const result = await runShell('bash artifacts/hold.sh', { timeout: 1 });
    const elapsed = Date.now() - started;

    expect(result.timedOut).toBe(true);
    expect(result.stdout).toContain('started');
    expect(elapsed).toBeLessThan(8000);
  }, 15000);

  test('cancellation resolves despite a background child holding stdout/stderr', async () => {
    const controller = new AbortController();
    await Bun.write(
      vfs.resolveVirtual('artifacts/hold.sh'),
      `(trap '' TERM; exec sleep 5) & echo started; sleep 5`,
    );
    setTimeout(() => controller.abort(), 500);

    const started = Date.now();
    const result = await runShell('bash artifacts/hold.sh', { signal: controller.signal });
    const elapsed = Date.now() - started;

    expect(result.cancelled).toBe(true);
    expect(result.stdout).toContain('started');
    expect(elapsed).toBeLessThan(8000);
  }, 15000);
});

describe('shell guard rules', () => {
  const blocked = (command: string, cwd = 'artifacts') => {
    const result = analyzeShell(command, { cwd });
    return 'violation' in result ? result.violation : null;
  };

  test('absolute POSIX paths are blocked', () => {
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
    const bs = String.fromCharCode(92);
    expect(blocked('ls C:/Windows/System32/config')?.rule).toBe('windows-path');
    expect(blocked('ls C:/Windows')?.rule).toBe('windows-path');
    expect(blocked(`cat '${bs}${bs}server${bs}share${bs}file'`)?.rule).toBe('windows-path');
    expect(blocked('cd D:')?.rule).toBe('cd-outside');
  });

  test('parent traversal is blocked everywhere', () => {
    expect(blocked('cd ..')?.rule).toBe('parent-traversal');
    expect(blocked('cat ../../etc/passwd')?.rule).toBe('parent-traversal');
    expect(blocked('cat foo/../../bar')?.rule).toBe('parent-traversal');
  });

  test('redirections and write commands outside artifacts/ are blocked', () => {
    expect(blocked('echo hi > /tmp/out')?.rule).toBe('write-outside');
    expect(blocked('echo hi > out.txt', 'workspace')?.rule).toBe('write-outside');
    expect(blocked('echo hi > workspace/out.txt')?.rule).toBe('write-outside');
    expect(blocked('echo hi >> ../out.txt')?.rule).toBe('parent-traversal');
    expect(blocked('echo hi 2> /tmp/err')?.rule).toBe('write-outside');
    expect(blocked('tee /tmp/out')?.rule).toBe('absolute-path');
    expect(blocked('tee out.txt', 'workspace')?.rule).toBe('write-outside-cmd');
    expect(blocked('cp artifacts/a workspace/b')?.rule).toBe('write-outside-cmd');
    expect(blocked('mv artifacts/a workspace/b')?.rule).toBe('write-outside-cmd');
    expect(blocked('dd if=artifacts/a of=workspace/b')?.rule).toBe('write-outside-cmd');
    expect(blocked('rm workspace/foo')?.rule).toBe('write-outside-cmd');
    expect(blocked('mkdir workspace/dir')?.rule).toBe('write-outside-cmd');
    expect(blocked('chmod 755 workspace/foo')?.rule).toBe('write-outside-cmd');
  });

  test('reads inside the roots are allowed', () => {
    expect(blocked('cat workspace/foo')).toBeNull();
    expect(blocked('ls artifacts')).toBeNull();
    expect(blocked('git status')).toBeNull();
  });

  test('writes into artifacts/ are allowed', () => {
    expect(blocked('echo hi > artifacts/out.txt')).toBeNull();
    expect(blocked('echo hi >> artifacts/out.txt')).toBeNull();
    expect(blocked('echo hi > out.txt', 'artifacts')).toBeNull();
    expect(blocked('tee artifacts/out.txt')).toBeNull();
    expect(blocked('tee out.txt', 'artifacts')).toBeNull();
    expect(blocked('cp workspace/foo artifacts/foo')).toBeNull();
    expect(blocked('mkdir -p artifacts/sub')).toBeNull();
    expect(blocked('rm artifacts/old.txt')).toBeNull();
  });
});
