/**
 * Pure helpers behind scripts/setup.ts: where the uv and Node.js toolchains
 * live, which prebuilt Node archive matches the current platform, whether a
 * download really is an archive, how a directory is prepended to PATH, and
 * whether `bun link` really left a usable `podlet` command behind.
 *
 * Nothing here touches the filesystem or the network, so every rule below is
 * unit-tested in scripts/toolchain.test.ts.
 */
import * as path from 'node:path';

/** Join path segments the way the TARGET platform does, not the host. */
function join(platform: string, ...parts: string[]): string {
  const sep = platform === 'win32' ? '\\' : '/';
  return parts.join(sep);
}

/**
 * Node.js LTS used when `npx` is missing. Bump this when a newer LTS lands;
 * the archive names/URLs are derived from it, so nothing else changes.
 */
export const NODE_LTS_VERSION = 'v24.24.0';

export type ArchiveKind = 'tar.gz' | 'zip';

export type NodeArchive = {
  /** e.g. `node-v24.24.0-linux-x64.tar.gz` */
  archiveName: string;
  /** e.g. `node-v24.24.0-linux-x64` — the top-level folder inside the archive */
  folder: string;
  kind: ArchiveKind;
};

/**
 * The official nodejs.org prebuilt archive for a platform/arch pair, or null
 * when upstream publishes nothing for it (e.g. linux-armv7, win32-ia32).
 */
export function nodeArchive(version: string, platform: string, arch: string): NodeArchive | null {
  const v = version.startsWith('v') ? version : `v${version}`;
  let slug: string;
  let kind: ArchiveKind;

  if (platform === 'win32') {
    if (arch !== 'x64' && arch !== 'arm64') return null;
    slug = `win-${arch === 'arm64' ? 'arm64' : 'x64'}`;
    kind = 'zip';
  } else if (platform === 'darwin') {
    if (arch !== 'x64' && arch !== 'arm64') return null;
    slug = `darwin-${arch}`;
    kind = 'tar.gz';
  } else if (platform === 'linux') {
    if (arch !== 'x64' && arch !== 'arm64') return null;
    slug = `linux-${arch}`;
    kind = 'tar.gz';
  } else {
    return null;
  }

  const folder = `node-${v}-${slug}`;
  return { archiveName: `${folder}.${kind}`, folder, kind };
}

/** The nodejs.org download URL for a prebuilt archive. */
export function nodeDownloadUrl(version: string, archive: NodeArchive): string {
  const v = version.startsWith('v') ? version : `v${version}`;
  return `https://nodejs.org/dist/${v}/${archive.archiveName}`;
}

/** Where uv's installer drops uv/uvx by default (no XDG override). */
export function uvBinDir(home: string): string {
  return path.join(home, '.local', 'bin');
}

/** Where the user-local Node.js tree is extracted. Never system-wide. */
export function nodeInstallDir(platform: string, home: string, env: Record<string, string | undefined>): string {
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA ?? join(platform, home, 'AppData', 'Local');
    return join(platform, localAppData, 'node');
  }
  return join(platform, home, '.local', 'node');
}

/** The directory holding the node/npm/npx executables inside the install dir. */
export function nodeBinDir(platform: string, installDir: string): string {
  return platform === 'win32' ? installDir : join(platform, installDir, 'bin');
}

function normalizeEntry(entry: string, caseInsensitive: boolean): string {
  const trimmed = entry.trim().replace(/[\\/]+$/, '').replace(/\\/g, '/');
  return caseInsensitive ? trimmed.toLowerCase() : trimmed;
}

/** True when `dir` is already one of the entries in a PATH-style string. */
export function isOnPath(
  currentPath: string,
  dir: string,
  delimiter: string = path.delimiter,
  caseInsensitive = false,
): boolean {
  const target = normalizeEntry(dir, caseInsensitive);
  if (!target) return false;
  return currentPath
    .split(delimiter)
    .some((entry) => normalizeEntry(entry, caseInsensitive) === target);
}

/**
 * Prepend `dir` to a PATH-style string. Returns null when `dir` is already
 * present, so callers can tell whether anything changed.
 */
export function prependPath(
  currentPath: string,
  dir: string,
  delimiter: string = path.delimiter,
  caseInsensitive = false,
): string | null {
  if (isOnPath(currentPath, dir, delimiter, caseInsensitive)) return null;
  return currentPath ? `${dir}${delimiter}${currentPath}` : dir;
}

/** True for `C:\a\b`, `C:/a/b` and `\\server\share` — a path written the Windows way. */
function isWindowsStyle(p: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith('\\\\');
}

/** True for `/a/b`, `C:\a\b` and `\\server\share`, on any host. */
function looksAbsolute(p: string): boolean {
  return p.startsWith('/') || isWindowsStyle(p);
}

/**
 * Join with the separator style of `base`, so a Windows path literal stays a
 * Windows path even when this runs under a posix host (unit tests do exactly
 * that) — a plain path.join would emit mixed separators.
 */
function joinFor(base: string, ...parts: string[]): string {
  return isWindowsStyle(base) ? path.win32.join(base, ...parts) : path.join(base, ...parts);
}

/** dirname() for the style of path we were handed, not the style of the host. */
function dirNameFor(p: string): string {
  return isWindowsStyle(p) ? path.win32.dirname(p) : path.posix.dirname(p);
}

export type CliLinkStatus = 'linked' | 'no-shim' | 'not-on-path';

/**
 * Ordered, de-duplicated list of directories that may hold the `podlet` shim
 * `bun link` writes. Order is significant: the caller takes the FIRST dir that
 * actually contains a shim, so the list doubles as a priority order.
 *
 *   1. `$BUN_INSTALL/bin`  — an explicit BUN_INSTALL is a deliberate choice
 *      (the user's or a package manager's), so it outranks the defaults.
 *   2. `~/.bun/bin`        — bun's documented default global bin dir, used
 *      whenever BUN_INSTALL is unset.
 *   3. dirname(execPath)   — the running bun's own directory: a last-resort
 *      safety net for installs that keep the global bin next to the binary
 *      instead of under ~/.bun (some package-manager layouts).
 *
 * An empty/whitespace BUN_INSTALL counts as unset (`BUN_INSTALL=""` would
 * otherwise yield the useless relative path `bin`), and a relative execPath
 * contributes nothing because dirname("bun") is `.`.
 */
export function bunBinCandidates(
  env: Record<string, string | undefined>,
  execPath: string,
  home: string,
): string[] {
  const raw: string[] = [];
  const bunInstall = env.BUN_INSTALL?.trim();
  if (bunInstall) raw.push(joinFor(bunInstall, 'bin'));
  if (home) raw.push(joinFor(home, '.bun', 'bin'));
  if (execPath && looksAbsolute(execPath)) raw.push(dirNameFor(execPath));

  // De-dupe on the normalized form (separator + trailing-slash insensitive) so
  // an explicit BUN_INSTALL pointing at ~/.bun is checked once, not twice. Case
  // is preserved on purpose: on a posix host /Home/u and /home/u are two
  // different directories and collapsing them would hide a real mismatch.
  const seen = new Set<string>();
  const out: string[] = [];
  for (const dir of raw) {
    const key = normalizeEntry(dir, false);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(dir);
  }
  return out;
}

/**
 * Turn "did we find a shim" + "is its directory on PATH" into the one verdict
 * setup.ts prints. `bun link` exiting 0 only proves the package was registered,
 * never that a `podlet` command is runnable, so the verdict is derived from the
 * filesystem (shimDir) instead of from bun's exit code.
 *
 *   - no shim anywhere        -> 'no-shim'     (report the first candidate dir:
 *                                that is where bun should have written it)
 *   - shim present, dir on PATH  -> 'linked'
 *   - shim present, dir not on PATH -> 'not-on-path'
 */
export function classifyCliLink(input: {
  candidates: string[];
  shimDir: string | null;
  currentPath: string;
  delimiter?: string;
  caseInsensitive?: boolean;
}): { status: CliLinkStatus; dir: string } {
  const {
    candidates,
    shimDir,
    currentPath,
    delimiter = path.delimiter,
    caseInsensitive = false,
  } = input;

  if (shimDir === null) return { status: 'no-shim', dir: candidates[0] ?? '' };
  if (isOnPath(currentPath, shimDir, delimiter, caseInsensitive)) {
    return { status: 'linked', dir: shimDir };
  }
  return { status: 'not-on-path', dir: shimDir };
}

/**
 * A downloaded file is only extracted if its magic bytes match the expected
 * archive kind — a captive portal or a proxy error page saves as valid
 * "HTML" and would otherwise blow up inside tar/Expand-Archive.
 */
export function looksLikeArchive(head: Uint8Array | ArrayLike<number>, kind: ArchiveKind): boolean {
  const b = Array.from(head as ArrayLike<number>);
  if (kind === 'zip') return b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04;
  return b[0] === 0x1f && b[1] === 0x8b;
}
