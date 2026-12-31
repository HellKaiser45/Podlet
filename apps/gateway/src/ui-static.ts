/**
 * Static web-UI discovery and freshness checks.
 *
 * `podlet serve --ui` mounts a *built* web app, never the sources. Deciding
 * where that build lives — the Docker image's `/app/frontend/dist` or the
 * monorepo's `apps/web/dist` — and whether it is older than the sources it was
 * made from, is pure filesystem work: every path is passed in, nothing here
 * boots a server or exits the process. That keeps both questions unit-testable
 * and keeps `server.ts` free of path guesswork.
 */
import type { Dirent } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';

/** The static UI shipped inside the Docker image. It wins over any other build. */
export const DOCKER_UI_DIR = '/app/frontend/dist';

/** The monorepo web package (`apps/web`), resolved from this file's location. */
export const WEB_APP_DIR = resolve(import.meta.dir, '../../web');

/** The one line printed when a build exists but predates the sources. */
export const STALE_BUILD_WARNING = '[podlet] web UI build predates source — run bun run build';

/**
 * Every path the checks below read. Injected so a test can point them at a
 * temp directory and so a caller can override the Docker layout.
 */
export interface WebUiPaths {
  /** Where a container image drops the built UI; `null` skips that check. */
  dockerDir?: string | null;
  /** Output directory of `bun run build` (`apps/web/dist`). */
  buildDir: string;
  /** Web sources: a newer file anywhere below it makes the build stale. */
  srcDir: string;
  /** Vite's entry HTML — an input too, and it lives outside `srcDir`. */
  srcEntry?: string | null;
}

/** The paths of this checkout. */
export const defaultWebUiPaths: WebUiPaths = {
  dockerDir: DOCKER_UI_DIR,
  buildDir: join(WEB_APP_DIR, 'dist'),
  srcDir: join(WEB_APP_DIR, 'src'),
  srcEntry: join(WEB_APP_DIR, 'index.html'),
};

/** Where the mounted UI came from. */
export type WebUiOrigin = 'docker' | 'monorepo';

/** Outcome of looking for a web UI build to mount. */
export type WebUiResolution =
  | { ok: true; origin: WebUiOrigin; dir: string; indexHtml: string }
  | { ok: false; reason: 'not-requested' }
  | { ok: false; reason: 'missing'; expected: string };

/** How a build compares to the sources it should have been made from. */
export type BuildFreshness = 'missing' | 'fresh' | 'stale';

async function hasIndexHtml(dir: string | null | undefined): Promise<boolean> {
  if (!dir) return false;
  try {
    return (await stat(join(dir, 'index.html'))).isFile();
  } catch {
    return false;
  }
}

/**
 * Pick the directory to mount as the static UI.
 *
 * The Docker layout is checked first and used whenever it exists, exactly as
 * before — a container has no monorepo around it. The monorepo build is only
 * considered when the caller asked for the UI (`serveUi`), and only
 * `bun run build` creates it: when it is absent the caller is told which path
 * is missing rather than left serving nothing.
 */
export async function resolveWebUiDir(
  paths: WebUiPaths = defaultWebUiPaths,
  options: { serveUi?: boolean } = {},
): Promise<WebUiResolution> {
  if (await hasIndexHtml(paths.dockerDir)) {
    const dir = paths.dockerDir as string;
    return { ok: true, origin: 'docker', dir, indexHtml: join(dir, 'index.html') };
  }
  // Headless (`podlet serve` without --ui) with no image layout: nothing to do.
  if (!(options.serveUi ?? true)) return { ok: false, reason: 'not-requested' };

  const indexHtml = join(paths.buildDir, 'index.html');
  if (await hasIndexHtml(paths.buildDir)) {
    return { ok: true, origin: 'monorepo', dir: paths.buildDir, indexHtml };
  }
  return { ok: false, reason: 'missing', expected: indexHtml };
}

/** The message printed when `--ui` was asked for and no build exists anywhere. */
export function missingBuildMessage(expected: string): string {
  return (
    `[podlet] no web UI build at ${expected} — nothing to serve for --ui.\n` +
    '[podlet] run: bun run build   (then start podlet again)'
  );
}

async function mtimeMs(file: string): Promise<number | null> {
  try {
    const info = await stat(file);
    return info.isFile() ? info.mtimeMs : null;
  } catch {
    return null;
  }
}

/** Newest mtime (ms) of any regular file below `dir`, or null when there is none. */
async function newestMtimeUnder(dir: string): Promise<number | null> {
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return null;
  }

  let newest: number | null = null;
  for (const entry of entries) {
    const full = join(dir, entry.name);
    const mtime = entry.isDirectory() ? await newestMtimeUnder(full) : await mtimeMs(full);
    if (mtime !== null && (newest === null || mtime > newest)) newest = mtime;
  }
  return newest;
}

/**
 * Does the build predate the sources it should have been made from?
 *
 * The newest mtime under `srcDir` (recursively) plus any `extraInputs` — the
 * Vite entry HTML lives outside `src/` — is compared against the built
 * `index.html`. A missing build is `'missing'`, never `'stale'`: callers report
 * the two differently (one is fatal for `--ui`, the other is a warning).
 */
export async function buildFreshness(
  distIndexPath: string,
  srcDir: string,
  extraInputs: string[] = [],
): Promise<BuildFreshness> {
  const built = await mtimeMs(distIndexPath);
  if (built === null) return 'missing';

  let newest = await newestMtimeUnder(srcDir);
  for (const input of extraInputs) {
    const mtime = await mtimeMs(input);
    if (mtime !== null && (newest === null || mtime > newest)) newest = mtime;
  }
  // No readable source to compare against: nothing to warn about.
  if (newest === null) return 'fresh';
  return newest > built ? 'stale' : 'fresh';
}

/** `buildFreshness()` as a yes/no — true only for `'stale'`. */
export async function isBuildStale(
  distIndexPath: string,
  srcDir: string,
  extraInputs: string[] = [],
): Promise<boolean> {
  return (await buildFreshness(distIndexPath, srcDir, extraInputs)) === 'stale';
}

/** Freshness of the checkout's own build, with every source input included. */
export function uiBuildFreshness(paths: WebUiPaths = defaultWebUiPaths): Promise<BuildFreshness> {
  return buildFreshness(
    join(paths.buildDir, 'index.html'),
    paths.srcDir,
    paths.srcEntry ? [paths.srcEntry] : [],
  );
}
