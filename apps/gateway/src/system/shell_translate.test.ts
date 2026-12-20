import { describe, test, expect, afterAll } from 'bun:test';
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import { symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { VirtualFileSystem } from './sandbox';
import { translateShell } from './shell_translate';

const tmpRoot = await mkdtemp(join(import.meta.dir, '.translate-test-'));
const vfs = new VirtualFileSystem(tmpRoot, 'run-1');
await vfs.ensureRunRoot();
const artifactsReal = vfs.resolveVirtual('artifacts');
const workspaceReal = vfs.resolveVirtual('workspace');

afterAll(async () => {
  await rm(tmpRoot, { recursive: true, force: true });
});

function quote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

describe('translateShell', () => {
  test('materialises $(date +%F) in a relative path word', () => {
    const result = translateShell('mkdir -p a/$(date +%F)', { cwd: 'artifacts' }, vfs);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.command).toMatch(/^mkdir -p 'a\/\d{4}-\d{2}-\d{2}'$/);
  });

  test('rewrites a rooted word to a quoted absolute path', async () => {
    await Bun.write(join(artifactsReal, 'x.txt'), 'x');
    const real = vfs.resolveVirtual('artifacts/x.txt');
    const result = translateShell('cat artifacts/x.txt', { cwd: 'artifacts' }, vfs);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.command).toBe(`cat ${quote(real)}`);
  });

  test('keeps a flag prefix and quotes the value separately', () => {
    const real = vfs.resolveVirtual('artifacts/t');
    const result = translateShell('cargo build --target-dir=artifacts/t', { cwd: 'artifacts' }, vfs);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.command).toBe(`cargo build ${quote('--target-dir=')}${quote(real)}`);
  });

  test('handles spaces and single quotes in filenames', async () => {
    await Bun.write(join(artifactsReal, 'my file.txt'), 'hello');
    const spaced = translateShell('cat "artifacts/my file.txt"', { cwd: 'artifacts' }, vfs);
    expect(spaced.ok).toBe(true);
    if (spaced.ok) {
      expect(spaced.command).toBe(`cat ${quote(vfs.resolveVirtual('artifacts/my file.txt'))}`);
    }

    await Bun.write(join(artifactsReal, "it's.txt"), 'quoted');
    const quoted = translateShell(`cat "artifacts/it's.txt"`, { cwd: 'artifacts' }, vfs);
    expect(quoted.ok).toBe(true);
    if (quoted.ok) {
      const real = vfs.resolveVirtual("artifacts/it's.txt");
      expect(quoted.command).toBe(`cat ${quote(real)}`);
      expect(quoted.command).toContain(`'\\''`);
    }
  });

  test('re-quotes a nested bash -c body after translating it', async () => {
    await Bun.write(join(artifactsReal, 'nested-x'), 'inner');
    const real = vfs.resolveVirtual('artifacts/nested-x');
    const result = translateShell('bash -c "cat artifacts/nested-x"', { cwd: 'artifacts' }, vfs);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.command).toBe(`bash -c ${quote(`cat ${quote(real)}`)}`);
  });

  test('expands a glob with matches and leaves it untouched when nothing matches', async () => {
    await mkdir(join(artifactsReal, 'glob'), { recursive: true });
    await Bun.write(join(artifactsReal, 'glob/a.png'), 'a');
    await Bun.write(join(artifactsReal, 'glob/b.png'), 'b');

    const expanded = translateShell('ls artifacts/glob/*.png', { cwd: 'artifacts' }, vfs);
    expect(expanded.ok).toBe(true);
    if (expanded.ok) {
      const a = quote(vfs.resolveVirtual('artifacts/glob/a.png'));
      const b = quote(vfs.resolveVirtual('artifacts/glob/b.png'));
      expect(expanded.command).toBe(`ls ${a} ${b}`);
    }

    const noMatch = translateShell('ls artifacts/glob/*.zzz', { cwd: 'artifacts' }, vfs);
    expect(noMatch.ok).toBe(true);
    if (noMatch.ok) {
      expect(noMatch.command).toBe('ls artifacts/glob/*.zzz');
    }
  });

  test('leaves a relative word untouched after validating it', () => {
    const result = translateShell('cat x.txt', { cwd: 'artifacts' }, vfs);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.command).toBe('cat x.txt');
  });

  test('rejects a symlink escape through a rooted candidate', () => {
    try {
      symlinkSync(workspaceReal, join(artifactsReal, 'link'));
    } catch { /* already created by another test */ }
    const result = translateShell('cat artifacts/link/x', { cwd: 'artifacts' }, vfs);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.violation.rule).toBe('symlink-escape');
  });

  test('rejects a symlink escape through a relative candidate', () => {
    try {
      symlinkSync(workspaceReal, join(artifactsReal, 'link'));
    } catch { /* already created by another test */ }
    const result = translateShell('cat link/x', { cwd: 'artifacts' }, vfs);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.violation.rule).toBe('symlink-escape');
  });

  test('rejects an unassigned skill as path-escape', () => {
    const result = translateShell('cat skills/other/SKILL.md', { cwd: 'artifacts' }, vfs);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.violation.rule).toBe('path-escape');
  });

  test('returns the guard violation before translating', () => {
    const result = translateShell('cat /etc/passwd', { cwd: 'artifacts' }, vfs);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.violation.rule).toBe('absolute-path');
  });
});
