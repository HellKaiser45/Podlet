import { describe, expect, test } from 'bun:test';
import {
  isOnPath,
  looksLikeArchive,
  NODE_LTS_VERSION,
  nodeArchive,
  nodeBinDir,
  nodeDownloadUrl,
  nodeInstallDir,
  prependPath,
  uvBinDir,
} from './toolchain.ts';

const GZIP = [0x1f, 0x8b, 0x08, 0x00];
const ZIP = [0x50, 0x4b, 0x03, 0x04];
const HTML = [...'<!DOCTYPE html>'].map((c) => c.charCodeAt(0));

describe('nodeArchive', () => {
  test('linux x64 gets a tar.gz named after the version and platform', () => {
    const a = nodeArchive('v24.24.0', 'linux', 'x64')!;
    expect(a).toEqual({
      archiveName: 'node-v24.24.0-linux-x64.tar.gz',
      folder: 'node-v24.24.0-linux-x64',
      kind: 'tar.gz',
    });
  });

  test('darwin arm64 and x64 are separate prebuilt tarballs', () => {
    expect(nodeArchive('v24.24.0', 'darwin', 'arm64')!.archiveName).toBe('node-v24.24.0-darwin-arm64.tar.gz');
    expect(nodeArchive('v24.24.0', 'darwin', 'x64')!.archiveName).toBe('node-v24.24.0-darwin-x64.tar.gz');
  });

  test('windows gets a zip (Expand-Archive friendly)', () => {
    const a = nodeArchive('v24.24.0', 'win32', 'x64')!;
    expect(a.archiveName).toBe('node-v24.24.0-win-x64.zip');
    expect(a.kind).toBe('zip');
    expect(nodeArchive('v24.24.0', 'win32', 'arm64')!.archiveName).toBe('node-v24.24.0-win-arm64.zip');
  });

  test('a version without the leading v is accepted', () => {
    expect(nodeArchive('24.24.0', 'linux', 'x64')!.archiveName).toBe('node-v24.24.0-linux-x64.tar.gz');
  });

  test('platforms with no upstream prebuilt return null instead of a 404 URL', () => {
    expect(nodeArchive('v24.24.0', 'linux', 'ia32')).toBeNull();
    expect(nodeArchive('v24.24.0', 'win32', 'ia32')).toBeNull();
    expect(nodeArchive('v24.24.0', 'sunos', 'x64')).toBeNull();
  });
});

describe('nodeDownloadUrl', () => {
  test('points at the official dist dir for the pinned LTS', () => {
    const a = nodeArchive(NODE_LTS_VERSION, 'linux', 'x64')!;
    expect(nodeDownloadUrl(NODE_LTS_VERSION, a)).toBe(
      `https://nodejs.org/dist/${NODE_LTS_VERSION}/node-${NODE_LTS_VERSION}-linux-x64.tar.gz`,
    );
  });
});

describe('install locations', () => {
  test('uv goes to ~/.local/bin on every unix-like platform', () => {
    expect(uvBinDir('/home/u')).toBe('/home/u/.local/bin');
  });

  test('node is user-local: ~/.local/node on unix, %LOCALAPPDATA%\\node on Windows', () => {
    expect(nodeInstallDir('linux', '/home/u', {})).toBe('/home/u/.local/node');
    expect(nodeInstallDir('darwin', '/Users/u', {})).toBe('/Users/u/.local/node');
    expect(nodeInstallDir('win32', 'C:\\Users\\u', { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' })).toBe(
      'C:\\Users\\u\\AppData\\Local\\node',
    );
  });

  test('the bin dir is <install>/bin on unix and the install dir itself on Windows', () => {
    expect(nodeBinDir('linux', '/home/u/.local/node')).toBe('/home/u/.local/node/bin');
    expect(nodeBinDir('win32', 'C:\\Users\\u\\AppData\\Local\\node')).toBe(
      'C:\\Users\\u\\AppData\\Local\\node',
    );
  });
});

describe('looksLikeArchive', () => {
  test('accepts a real gzip and a real zip', () => {
    expect(looksLikeArchive(GZIP, 'tar.gz')).toBe(true);
    expect(looksLikeArchive(ZIP, 'zip')).toBe(true);
  });

  test('rejects an HTML error page saved under an archive name', () => {
    expect(looksLikeArchive(HTML, 'tar.gz')).toBe(false);
    expect(looksLikeArchive(HTML, 'zip')).toBe(false);
  });

  test('rejects an empty/truncated download', () => {
    expect(looksLikeArchive([], 'tar.gz')).toBe(false);
    expect(looksLikeArchive([0x50, 0x4b], 'zip')).toBe(false);
  });
});

describe('PATH prepend', () => {
  const bin = '/home/u/.local/node/bin';

  test('prepends the dir in front of the existing PATH', () => {
    expect(prependPath('/usr/bin:/bin', bin, ':', false)).toBe(`${bin}:/usr/bin:/bin`);
  });

  test('returns null when the dir is already present (setup stays idempotent)', () => {
    expect(prependPath(`/usr/bin:${bin}`, bin, ':', false)).toBeNull();
    expect(prependPath(`${bin}:/usr/bin`, bin, ':', false)).toBeNull();
  });

  test('treats a trailing slash as the same directory', () => {
    expect(isOnPath('/usr/bin', '/usr/bin/', ':', false)).toBe(true);
    expect(prependPath('/usr/bin', '/usr/bin/', ':', false)).toBeNull();
  });

  test('works on an empty PATH', () => {
    expect(prependPath('', bin, ':', false)).toBe(bin);
  });

  test('Windows: case-insensitive and tolerant of slash direction', () => {
    const winPath = 'C:\\Windows\\system32;C:\\Users\\u\\AppData\\Local\\node';
    expect(isOnPath(winPath, 'c:/users/u/appdata/local/node', ';', true)).toBe(true);
    expect(prependPath(winPath, 'C:\\Users\\u\\AppData\\Local\\node', ';', true)).toBeNull();
    expect(prependPath(winPath, 'C:\\Users\\u\\.local\\bin', ';', true)).toBe(
      `C:\\Users\\u\\.local\\bin;${winPath}`,
    );
  });

  test('a missing tool dir is not reported as already on PATH', () => {
    // simulate a fresh machine: neither uv nor node is on PATH
    const fresh = '/usr/local/bin:/usr/bin:/bin';
    expect(isOnPath(fresh, uvBinDir('/home/u'), ':', false)).toBe(false);
    expect(prependPath(fresh, uvBinDir('/home/u'), ':', false)).toBe(
      `/home/u/.local/bin:${fresh}`,
    );
  });
});
