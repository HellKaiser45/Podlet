/**
 * `bun run typecheck` — typecheck every app in the monorepo.
 *
 * Each project is a separate `tsc -p` run so they keep their own tsconfig
 * (different `types`, JSX, `rootDir`). Both always run: a failure in the
 * gateway must not hide the web errors, and the exit code is the aggregate —
 * non-zero if *either* project failed.
 *
 * The gateway's own known noise (TS6059 x2: `@podlet/types` and
 * `@podlet/config` live outside its `rootDir`) is left visible on purpose: the
 * point of this script is an accurate command, not a green one.
 */
import { resolve } from 'node:path';

const repoRoot = resolve(import.meta.dir, '..');
const projects = ['apps/gateway', 'apps/web'];

let failed = false;
for (const project of projects) {
  process.stderr.write(`[typecheck] ${project}\n`);
  // process.execPath is the running `bun`, so no reliance on `bunx` being on PATH.
  const run = Bun.spawnSync([process.execPath, 'x', 'tsc', '--noEmit', '-p', project], {
    cwd: repoRoot,
    stdout: 'inherit',
    stderr: 'inherit',
  });
  if (run.exitCode !== 0) {
    failed = true;
    process.stderr.write(`[typecheck] ${project} failed (exit ${run.exitCode})\n`);
  }
}

process.exit(failed ? 1 : 0);
