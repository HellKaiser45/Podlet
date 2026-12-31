import { serveCommand } from '../apps/cli/src/serve.ts';
import { STALE_BUILD_WARNING, defaultWebUiPaths, uiBuildFreshness } from '../apps/gateway/src/ui-static.ts';
import { resolve } from 'node:path';

/**
 * `bun run start` is the dev-server-style entry point. It delegates to the real
 * product path (`podlet serve --ui`), which starts the agent core on loopback
 * with the core secret, mounts the web build, prints the pairing QR and runs
 * the LAN self-probe. Keeps the process in the foreground.
 *
 * `--ui` refuses to start without a build, so the "run it from a fresh clone"
 * command builds one first when it is absent. A build that merely predates the
 * sources is only warned about: rebuilding on every start would cost minutes.
 */
const repoRoot = resolve(import.meta.dir, '..');

const freshness = await uiBuildFreshness();
if (freshness === 'missing') {
  process.stderr.write(
    `[podlet] no web UI build at ${defaultWebUiPaths.buildDir} — building it now (bun run build)\n`,
  );
  // process.execPath is the running bun, so this needs nothing on PATH.
  const build = Bun.spawnSync([process.execPath, 'run', 'build'], {
    cwd: repoRoot,
    stdout: 'inherit',
    stderr: 'inherit',
  });
  if (build.exitCode !== 0) {
    process.stderr.write(
      '[podlet] web UI build failed — fix the error above, or run "bun run build" yourself and retry\n',
    );
    process.exit(build.exitCode || 1);
  }
} else if (freshness === 'stale') {
  process.stderr.write(`${STALE_BUILD_WARNING}\n`);
}

await serveCommand({ ui: true });
