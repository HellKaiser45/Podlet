/**
 * resolveCliLink() against a real temp filesystem.
 *
 * The unit tests in toolchain.test.ts cover the pure classification; this file
 * covers the part that touches disk: lstat-based probing, the self-written shim
 * when `bun link` left nothing usable, and the dangling-symlink repair. It is
 * the regression test for "setup said [ok] podlet linked and the user got
 * fish: Unknown command: podlet".
 */
import { afterEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { resolveCliLink } from './setup.ts';

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'podlet-link-'));
  dirs.push(dir);
  return dir;
}

/** A stand-in for apps/cli/src/index.ts: only its existence matters here. */
function fakeEntry(dir: string): string {
  const entry = path.join(dir, 'index.ts');
  writeFileSync(entry, '#!/usr/bin/env bun\n');
  return entry;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try {
      chmodSync(path.join(dir, 'bin'), 0o755);
    } catch {
      /* not a dir we chmodded */
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('resolveCliLink', () => {
  test('writes the shim itself when nothing is there, and reports linked', () => {
    const home = tempDir();
    const bin = path.join(home, 'bin');
    mkdirSync(bin);
    const entry = fakeEntry(home);

    const res = resolveCliLink({
      candidates: [bin],
      shimName: 'podlet',
      entry,
      currentPath: `/usr/bin:${bin}`,
      delimiter: ':',
      caseInsensitive: false,
    });

    expect(res.wroteOwnShim).toBe(bin);
    expect(res.status).toBe('linked');
    expect(res.dir).toBe(bin);
    const shim = path.join(bin, 'podlet');
    expect(lstatSync(shim).isSymbolicLink()).toBe(true);
    expect(readlinkSync(shim)).toBe(entry);
    expect(existsSync(shim)).toBe(true);
  });

  test('repairs a dangling symlink instead of reporting "no shim"', () => {
    const home = tempDir();
    const bin = path.join(home, 'bin');
    mkdirSync(bin);
    const entry = fakeEntry(home);
    // stale shim from an earlier link whose target is gone
    symlinkSync(path.join(home, 'gone', 'index.ts'), path.join(bin, 'podlet'));

    const res = resolveCliLink({
      candidates: [bin],
      shimName: 'podlet',
      entry,
      currentPath: bin,
      delimiter: ':',
      caseInsensitive: false,
    });

    expect(res.wroteOwnShim).toBe(bin);
    expect(res.status).toBe('linked');
    expect(readlinkSync(path.join(bin, 'podlet'))).toBe(entry);
  });

  test('a resolving shim is left alone — nothing is rewritten', () => {
    const home = tempDir();
    const bin = path.join(home, 'bin');
    mkdirSync(bin);
    const entry = fakeEntry(home);
    const other = path.join(home, 'other-entry.ts');
    writeFileSync(other, '#!/usr/bin/env bun\n');
    symlinkSync(other, path.join(bin, 'podlet'));

    const res = resolveCliLink({
      candidates: [bin],
      shimName: 'podlet',
      entry,
      currentPath: `/usr/bin:${bin}`,
      delimiter: ':',
      caseInsensitive: false,
    });

    expect(res.wroteOwnShim).toBeNull();
    expect(res.status).toBe('linked');
    expect(readlinkSync(path.join(bin, 'podlet'))).toBe(other);
  });

  test('a shim outside PATH is not-on-path, and no shim is invented', () => {
    const home = tempDir();
    const bin = path.join(home, 'bin');
    mkdirSync(bin);
    const entry = fakeEntry(home);
    symlinkSync(entry, path.join(bin, 'podlet'));

    const res = resolveCliLink({
      candidates: [bin],
      shimName: 'podlet',
      entry,
      currentPath: '/usr/bin:/bin',
      delimiter: ':',
      caseInsensitive: false,
    });

    expect(res.status).toBe('not-on-path');
    expect(res.wroteOwnShim).toBeNull();
  });

  test('an unwritable candidate dir yields no-shim, not a crash', () => {
    const home = tempDir();
    const bin = path.join(home, 'bin');
    mkdirSync(bin);
    chmodSync(bin, 0o500);
    const entry = fakeEntry(home);

    const res = resolveCliLink({
      candidates: [bin],
      shimName: 'podlet',
      entry,
      currentPath: bin,
      delimiter: ':',
      caseInsensitive: false,
    });

    expect(res.wroteOwnShim).toBeNull();
    expect(res.status).toBe('no-shim');
    expect(existsSync(path.join(bin, 'podlet'))).toBe(false);
  });

  test('falls through to the next writable candidate', () => {
    const home = tempDir();
    const readOnly = path.join(home, 'ro');
    const writable = path.join(home, 'rw');
    mkdirSync(readOnly);
    mkdirSync(writable);
    chmodSync(readOnly, 0o500);
    const entry = fakeEntry(home);

    const res = resolveCliLink({
      candidates: [readOnly, writable],
      shimName: 'podlet',
      entry,
      currentPath: `/usr/bin:${writable}`,
      delimiter: ':',
      caseInsensitive: false,
    });

    expect(res.wroteOwnShim).toBe(writable);
    expect(res.status).toBe('linked');
    expect(existsSync(path.join(readOnly, 'podlet'))).toBe(false);
    expect(readlinkSync(path.join(writable, 'podlet'))).toBe(entry);
  });
});
