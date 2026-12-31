import { afterAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  STALE_BUILD_WARNING,
  buildFreshness,
  defaultWebUiPaths,
  isBuildStale,
  missingBuildMessage,
  resolveWebUiDir,
  uiBuildFreshness,
  type WebUiPaths,
} from './ui-static';

const tempRoots: string[] = [];

afterAll(async () => {
  for (const dir of tempRoots) {
    await rm(dir, { recursive: true, force: true });
  }
});

// Fixed mtimes: "stale" must never depend on how fast the test writes files.
const OLD = new Date('2026-01-01T00:00:00.000Z');
const NEW = new Date('2026-01-02T00:00:00.000Z');

interface Fixture {
  /** Paths of a fake `apps/web`: no build yet, empty `src/`, no Docker layout. */
  paths: WebUiPaths;
  dockerDir: string;
  dockerIndex: string;
  distIndex: string;
}

async function fixture(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), 'podlet-ui-static-test-'));
  tempRoots.push(root);
  const webDir = join(root, 'web');
  const dockerDir = join(root, 'app-frontend-dist');
  const paths: WebUiPaths = {
    dockerDir,
    buildDir: join(webDir, 'dist'),
    srcDir: join(webDir, 'src'),
    srcEntry: join(webDir, 'index.html'),
  };
  await mkdir(paths.srcDir, { recursive: true });
  return {
    paths,
    dockerDir,
    dockerIndex: join(dockerDir, 'index.html'),
    distIndex: join(paths.buildDir, 'index.html'),
  };
}

/** Write a file at an explicit mtime, so freshness is deterministic. */
async function writeFileAt(file: string, when: Date): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, '<!doctype html>\n');
  await utimes(file, when, when);
}

describe('resolveWebUiDir', () => {
  test('dir missing: reports the expected path instead of serving nothing', async () => {
    const { paths, distIndex } = await fixture();

    const resolved = await resolveWebUiDir(paths, { serveUi: true });

    expect(resolved).toEqual({ ok: false, reason: 'missing', expected: distIndex });
    // The message names the missing path and the command that creates it.
    const message = missingBuildMessage(distIndex);
    expect(message).toContain(distIndex);
    expect(message).toContain('bun run build');
  });

  test('dir missing: a headless serve asks for no UI and is not an error', async () => {
    const { paths } = await fixture();

    expect(await resolveWebUiDir(paths, { serveUi: false })).toEqual({
      ok: false,
      reason: 'not-requested',
    });
  });

  test('dir present: mounts the monorepo build when --ui asked for it', async () => {
    const { paths, distIndex } = await fixture();
    await writeFileAt(distIndex, NEW);

    expect(await resolveWebUiDir(paths, { serveUi: true })).toEqual({
      ok: true,
      origin: 'monorepo',
      dir: paths.buildDir,
      indexHtml: distIndex,
    });
  });

  test('dir present: the Docker image layout still wins', async () => {
    const { paths, dockerDir, dockerIndex, distIndex } = await fixture();
    await writeFileAt(dockerIndex, NEW);
    await writeFileAt(distIndex, NEW);

    expect(await resolveWebUiDir(paths, { serveUi: true })).toEqual({
      ok: true,
      origin: 'docker',
      dir: dockerDir,
      indexHtml: dockerIndex,
    });
  });
});

describe('build freshness', () => {
  test('dir present + fresh: a build newer than every source is fresh', async () => {
    const { paths, distIndex } = await fixture();
    await writeFileAt(join(paths.srcDir, 'index.tsx'), OLD);
    await writeFileAt(join(paths.srcDir, 'components', 'App.tsx'), OLD);
    await writeFileAt(paths.srcEntry as string, OLD);
    await writeFileAt(distIndex, NEW);

    expect(await uiBuildFreshness(paths)).toBe('fresh');
    expect(await isBuildStale(distIndex, paths.srcDir, [paths.srcEntry as string])).toBe(false);
  });

  test('dir present + stale: one nested source newer than the build is stale', async () => {
    const { paths, distIndex } = await fixture();
    await writeFileAt(paths.srcEntry as string, OLD);
    await writeFileAt(distIndex, OLD);
    await writeFileAt(join(paths.srcDir, 'components', 'App.tsx'), NEW);

    expect(await uiBuildFreshness(paths)).toBe('stale');
    expect(await isBuildStale(distIndex, paths.srcDir)).toBe(true);
    expect(STALE_BUILD_WARNING).toBe('[podlet] web UI build predates source — run bun run build');
  });

  test('a newer Vite entry index.html outside src/ also makes the build stale', async () => {
    const { paths, distIndex } = await fixture();
    await writeFileAt(join(paths.srcDir, 'index.tsx'), OLD);
    await writeFileAt(distIndex, OLD);
    await writeFileAt(paths.srcEntry as string, NEW);

    expect(await uiBuildFreshness(paths)).toBe('stale');
  });

  test('dir missing: a missing build is "missing", never "stale"', async () => {
    const { paths, distIndex } = await fixture();
    await writeFileAt(join(paths.srcDir, 'index.tsx'), NEW);

    expect(await uiBuildFreshness(paths)).toBe('missing');
    expect(await isBuildStale(distIndex, paths.srcDir)).toBe(false);
  });

  test('no readable source is not a staleness signal', async () => {
    const { paths, distIndex } = await fixture();
    await writeFileAt(distIndex, OLD);

    expect(await buildFreshness(distIndex, join(paths.srcDir, 'no-such-dir'))).toBe('fresh');
  });
});

describe('defaultWebUiPaths', () => {
  test('points at this checkout build, its sources and the Docker layout', () => {
    const norm = (p: string | null | undefined) => (p ?? '').replace(/\\/g, '/');
    expect(norm(defaultWebUiPaths.buildDir).endsWith('apps/web/dist')).toBe(true);
    expect(norm(defaultWebUiPaths.srcDir).endsWith('apps/web/src')).toBe(true);
    expect(norm(defaultWebUiPaths.srcEntry).endsWith('apps/web/index.html')).toBe(true);
    expect(defaultWebUiPaths.dockerDir).toBe('/app/frontend/dist');
  });
});
