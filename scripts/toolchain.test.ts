import { describe, expect, test } from 'bun:test';
import {
  bunBinCandidates,
  classifyCliLink,
  describeCliLink,
  directCliEntry,
  isOnPath,
  looksLikeArchive,
  manualShimCommand,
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

describe('bun bin candidates', () => {
  const home = '/home/u';
  const bun = '/usr/local/bin/bun';

  test('BUN_INSTALL first, ~/.bun/bin second, the running bun dir last', () => {
    expect(bunBinCandidates({ BUN_INSTALL: '/opt/bun' }, bun, home)).toEqual([
      '/opt/bun/bin',
      '/home/u/.bun/bin',
      '/usr/local/bin',
    ]);
  });

  test('unset BUN_INSTALL falls back to bun default ~/.bun/bin', () => {
    expect(bunBinCandidates({}, bun, home)).toEqual(['/home/u/.bun/bin', '/usr/local/bin']);
  });

  test('an empty or whitespace BUN_INSTALL counts as unset', () => {
    // BUN_INSTALL="" would otherwise yield the useless relative path `bin`.
    expect(bunBinCandidates({ BUN_INSTALL: '' }, bun, home)).toEqual([
      '/home/u/.bun/bin',
      '/usr/local/bin',
    ]);
    expect(bunBinCandidates({ BUN_INSTALL: '   ' }, bun, home)).toEqual([
      '/home/u/.bun/bin',
      '/usr/local/bin',
    ]);
  });

  test('dedupes when BUN_INSTALL points at ~/.bun', () => {
    expect(bunBinCandidates({ BUN_INSTALL: '/home/u/.bun' }, bun, home)).toEqual([
      '/home/u/.bun/bin',
      '/usr/local/bin',
    ]);
  });

  test('dedupes a trailing slash and slash direction', () => {
    expect(bunBinCandidates({ BUN_INSTALL: '/home/u/.bun/' }, bun, home)).toEqual([
      '/home/u/.bun/bin',
      '/usr/local/bin',
    ]);
  });

  test('dedupes the running bun dir against an earlier candidate', () => {
    expect(bunBinCandidates({ BUN_INSTALL: '/opt/bun' }, '/opt/bun/bin/bun', home)).toEqual([
      '/opt/bun/bin',
      '/home/u/.bun/bin',
    ]);
  });

  test('an empty or relative execPath contributes nothing', () => {
    expect(bunBinCandidates({}, '', home)).toEqual(['/home/u/.bun/bin']);
    // dirname('bun') is '.', which would put the cwd on the candidate list
    expect(bunBinCandidates({}, 'bun', home)).toEqual(['/home/u/.bun/bin']);
  });

  test('a windows-style path keeps its own separator', () => {
    expect(
      bunBinCandidates(
        { BUN_INSTALL: 'C:\\Users\\u\\.bun' },
        'C:\\Users\\u\\.bun\\bin\\bun.exe',
        'C:\\Users\\u',
      ),
    ).toEqual(['C:\\Users\\u\\.bun\\bin']);
  });
});

describe('CLI link classification', () => {
  const shimDir = '/home/u/.bun/bin';
  const candidates = [shimDir, '/opt/bun/bin'];

  test('linked: the shim exists and its dir is on PATH', () => {
    expect(
      classifyCliLink({
        candidates,
        shimDir,
        currentPath: `/usr/local/bin:${shimDir}`,
        delimiter: ':',
        caseInsensitive: false,
      }),
    ).toEqual({ status: 'linked', dir: shimDir });
  });

  test('not-on-path: the shim exists but its dir is missing from PATH', () => {
    expect(
      classifyCliLink({
        candidates,
        shimDir,
        currentPath: '/usr/local/bin:/usr/bin',
        delimiter: ':',
        caseInsensitive: false,
      }),
    ).toEqual({ status: 'not-on-path', dir: shimDir });
  });

  test('no-shim: nothing found, so the first candidate is reported', () => {
    expect(
      classifyCliLink({
        candidates,
        shimDir: null,
        currentPath: `/usr/local/bin:${shimDir}`,
        delimiter: ':',
      }),
    ).toEqual({ status: 'no-shim', dir: shimDir });
  });

  test('no-shim with no candidates reports an empty dir, never undefined', () => {
    expect(classifyCliLink({ candidates: [], shimDir: null, currentPath: '' })).toEqual({
      status: 'no-shim',
      dir: '',
    });
  });

  test('a trailing slash on the PATH entry is the same directory', () => {
    expect(
      classifyCliLink({
        candidates,
        shimDir,
        currentPath: `/usr/local/bin:${shimDir}/`,
        delimiter: ':',
      }).status,
    ).toBe('linked');
  });

  test('delimiter and case-folding can be left to the host defaults', () => {
    const hostDelimiter = process.platform === 'win32' ? ';' : ':';
    expect(
      classifyCliLink({
        candidates,
        shimDir,
        currentPath: `/usr/local/bin${hostDelimiter}${shimDir}`,
      }),
    ).toEqual({ status: 'linked', dir: shimDir });
  });

  test('Windows: semicolon PATH, case-insensitive and slash-tolerant', () => {
    const winShim = 'C:\\Users\\u\\.bun\\bin';
    const winPath = 'C:\\Windows\\system32;c:/users/u/.bun/bin';
    expect(
      classifyCliLink({
        candidates: [winShim],
        shimDir: winShim,
        currentPath: winPath,
        delimiter: ';',
        caseInsensitive: true,
      }),
    ).toEqual({ status: 'linked', dir: winShim });

    // Without case folding the same entry is a mismatch — which is why setup.ts
    // passes isWin through as caseInsensitive.
    expect(
      classifyCliLink({
        candidates: [winShim],
        shimDir: winShim,
        currentPath: winPath,
        delimiter: ';',
        caseInsensitive: false,
      }),
    ).toEqual({ status: 'not-on-path', dir: winShim });
  });

  test('the delimiter matters: a ";"-joined PATH split on ":" finds nothing', () => {
    const winShim = 'C:\\Users\\u\\.bun\\bin';
    expect(
      classifyCliLink({
        candidates: [winShim],
        shimDir: winShim,
        currentPath: `C:\\Windows\\system32;${winShim}`,
        delimiter: ':',
        caseInsensitive: true,
      }).status,
    ).toBe('not-on-path');
  });
});

describe('classifyCliLink — dangling shims', () => {
  test('a stale symlink is reported as dangling-shim, not as no-shim', () => {
    // existsSync() is false for both, which is exactly why the two must be told
    // apart by lstat in setup.ts and by this extra branch here.
    expect(
      classifyCliLink({
        candidates: ['/home/u/.bun/bin'],
        shimDir: null,
        danglingDir: '/home/u/.bun/bin',
        currentPath: '/usr/bin:/home/u/.bun/bin',
      }),
    ).toEqual({ status: 'dangling-shim', dir: '/home/u/.bun/bin' });
  });

  test('no shim and no dangling entry is still no-shim, pointing at the first candidate', () => {
    expect(
      classifyCliLink({
        candidates: ['/home/u/.bun/bin', '/usr/local/bin'],
        shimDir: null,
        danglingDir: null,
        currentPath: '/usr/bin',
      }),
    ).toEqual({ status: 'no-shim', dir: '/home/u/.bun/bin' });
  });

  test('a resolving shim always wins over a dangling one elsewhere', () => {
    expect(
      classifyCliLink({
        candidates: ['/home/u/.bun/bin', '/usr/local/bin'],
        shimDir: '/usr/local/bin',
        danglingDir: '/home/u/.bun/bin',
        currentPath: '/usr/bin:/usr/local/bin',
      }),
    ).toEqual({ status: 'linked', dir: '/usr/local/bin' });
  });
});

describe('describeCliLink', () => {
  test('no-shim lists every directory bun could have used', () => {
    const lines = describeCliLink({
      status: 'no-shim',
      dir: '/home/u/.bun/bin',
      candidates: ['/home/u/.bun/bin', '/usr/local/bin'],
    });
    expect(lines[0]).toContain('no `podlet` shim was written');
    expect(lines).toContain('- /home/u/.bun/bin');
    expect(lines).toContain('- /usr/local/bin');
  });

  test('no-shim says so when there is no candidate at all', () => {
    const lines = describeCliLink({ status: 'no-shim', dir: '', candidates: [] });
    expect(lines.join('\n')).toContain('no global bin directory could be derived');
  });

  test('a missing shim never gets PATH guidance — the directory is usually already on PATH', () => {
    const text = describeCliLink({
      status: 'no-shim',
      dir: '/home/u/.bun/bin',
      candidates: ['/home/u/.bun/bin'],
    }).join('\n');
    expect(text).not.toContain('fish_add_path');
    expect(text).not.toContain('export PATH');
  });

  test('a dangling shim names the dead target', () => {
    const lines = describeCliLink({
      status: 'dangling-shim',
      dir: '/home/u/.bun/bin',
      candidates: ['/home/u/.bun/bin'],
      danglingTarget: '../../install/global/node_modules/@podlet/cli/src/index.ts',
    });
    expect(lines[0]).toContain('no longer exists');
    expect(lines[0]).toContain('@podlet/cli/src/index.ts');
  });

  test('only not-on-path mentions PATH', () => {
    const lines = describeCliLink({
      status: 'not-on-path',
      dir: '/home/u/.bun/bin',
      candidates: ['/home/u/.bun/bin'],
    });
    expect(lines[0]).toContain('not on your PATH');
  });
});

describe('directCliEntry / manualShimCommand', () => {
  test('the shim points at the repo CLI entry point', () => {
    expect(directCliEntry('/repo', 'linux')).toBe('/repo/apps/cli/src/index.ts');
    expect(directCliEntry('/repo', 'win32')).toBe('/repo\\apps\\cli\\src\\index.ts');
  });

  test('posix manual command is a copy-pasteable ln -sfn', () => {
    expect(
      manualShimCommand('/home/u/.bun/bin', 'podlet', '/repo/apps/cli/src/index.ts', 'linux'),
    ).toBe('ln -sfn "/repo/apps/cli/src/index.ts" "/home/u/.bun/bin/podlet"');
  });

  test('windows manual command uses New-Item -ItemType SymbolicLink', () => {
    const cmd = manualShimCommand('C:\\Users\\u\\.bun\\bin', 'podlet.exe', 'C:\\repo\\apps\\cli\\src\\index.ts', 'win32');
    expect(cmd).toContain('New-Item -ItemType SymbolicLink');
    expect(cmd).toContain('C:\\Users\\u\\.bun\\bin\\podlet.exe');
  });
});