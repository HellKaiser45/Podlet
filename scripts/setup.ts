/**
 * One-command native setup for Podlet.
 *
 *   bun run setup              install everything, in one idempotent pass
 *   bun run setup --reset      also wipe ~/.podlet and re-seed it from the template
 *   bun run setup --no-build   skip the web UI build (apps/web/dist)
 *   bun run setup --no-link    skip `bun link` (do not put `podlet` on your PATH)
 *
 * What it does, in order:
 *   1. checks Bun and Python (>= 3.10)
 *   2. installs JS workspace dependencies
 *   3. creates agent_core_py/.venv and pip-installs requirements.txt
 *   4. seeds ~/.podlet from the repo's .podlet/ template (missing files only)
 *   5. bun-links apps/cli so `podlet` is on your PATH
 *   6. builds the web UI so `podlet --start-ui` serves the real app
 *
 * Safe to re-run at any time: existing config and keys in ~/.podlet are kept
 * unless you pass --reset.
 */
import { $ } from 'bun';
import { existsSync, cpSync, rmSync, renameSync } from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';

const repoRoot = path.resolve(import.meta.dir, '..');
const podletDir = path.join(os.homedir(), '.podlet');
const isWin = process.platform === 'win32';
const pyCmd = isWin ? 'python' : 'python3';

const flags = new Set(process.argv.slice(2));
const reset = flags.has('--reset');
const skipBuild = flags.has('--no-build');
const skipLink = flags.has('--no-link');

function step(message: string): void {
  console.log(`\n  ▸ ${message}`);
}
function ok(message: string): void {
  console.log(`    [ok] ${message}`);
}
function warn(message: string): void {
  console.error(`    [!] ${message}`);
}

async function checkPython(): Promise<void> {
  let raw = '';
  try {
    raw = (await $`${pyCmd} --version`.text()).trim();
  } catch {
    console.error(`  [!] Python not found. Install Python 3.10+ (https://www.python.org) and re-run.`);
    process.exit(1);
  }
  const m = raw.match(/(\d+)\.(\d+)/);
  if (!m || +m[1] < 3 || (+m[1] === 3 && +m[2] < 10)) {
    console.error(`  [!] Python >= 3.10 required, got: ${raw}`);
    process.exit(1);
  }
  ok(raw);
}

async function main(): Promise<void> {
  console.log('\n╔════════════════════════════════════════╗');
  console.log('║            PODLET setup                ║');
  console.log('╚════════════════════════════════════════╝');

  // ── 1. Prerequisites ──────────────────────────────────
  step('Checking prerequisites');
  ok(`Bun ${Bun.version}`);
  await checkPython();

  // ── 2. JS dependencies ────────────────────────────────
  step('Installing JS dependencies');
  await $`bun install`.cwd(repoRoot);
  ok('workspace dependencies installed');

  // ── 3. Python agent core ──────────────────────────────
  step('Setting up the Python agent core (venv + pip)');
  const venvDir = path.join(repoRoot, 'agent_core_py', '.venv');
  if (!existsSync(venvDir)) {
    await $`${pyCmd} -m venv ${venvDir}`.cwd(repoRoot);
  }
  const pip = isWin
    ? path.join(venvDir, 'Scripts', 'pip.exe')
    : path.join(venvDir, 'bin', 'pip');
  await $`${pip} install -r ${path.join(repoRoot, 'agent_core_py', 'requirements.txt')}`.cwd(repoRoot);
  ok('agent core venv ready');

  // ── 4. Seed ~/.podlet ─────────────────────────────────
  step('Seeding ~/.podlet');
  if (reset && existsSync(podletDir)) {
    rmSync(podletDir, { recursive: true, force: true });
    ok(`removed existing ${podletDir} (--reset)`);
  }
  // Fill in missing files only — never overwrite config or API keys the user
  // already wrote unless --reset asked for a full re-seed.
  cpSync(path.join(repoRoot, '.podlet'), podletDir, {
    recursive: true,
    force: false,
    errorOnExist: false,
  });
  const envExample = path.join(podletDir, '.env.example');
  const envFile = path.join(podletDir, '.env');
  if (existsSync(envExample) && !existsSync(envFile)) {
    renameSync(envExample, envFile);
  }
  ok(`config ready at ${podletDir}`);

  // ── 5. Link the CLI ───────────────────────────────────
  if (!skipLink) {
    step('Linking the CLI (podlet on your PATH)');
    try {
      await $`bun link`.cwd(path.join(repoRoot, 'apps', 'cli'));
      ok('podlet linked');
    } catch (err: any) {
      warn(`bun link failed: ${err?.message ?? err} — you can still run: bun run apps/cli/src/index.ts`);
    }
    const bunBin = path.join(process.env.BUN_INSTALL ?? path.join(os.homedir(), '.bun'), 'bin');
    const onPath = (process.env.PATH ?? '').split(path.delimiter).includes(bunBin);
    if (!onPath) {
      warn(`${bunBin} is not on your PATH. Add it: export PATH="${bunBin}:$PATH"`);
    }
  } else {
    step('Skipping CLI link (--no-link)');
  }

  // ── 6. Build the web UI ───────────────────────────────
  if (!skipBuild) {
    step('Building the web UI (apps/web/dist)');
    await $`bun run build`.cwd(repoRoot);
    ok('web UI built');
  } else {
    step('Skipping web UI build (--no-build)');
  }

  // ── Done ──────────────────────────────────────────────
  console.log('\n  Podlet is ready.\n');
  console.log('  Next steps:');
  console.log(`    1. Put at least one provider key in ${path.join(podletDir, '.env')}`);
  console.log('    2. Start it:');
  console.log('         podlet --start-ui        # gateway + agent core + web UI at http://localhost:3000');
  console.log('         podlet run "hello"       # headless one-shot run (auto-starts the stack)');
  console.log('');
  if (!skipLink) {
    console.log('  If `podlet` is not found, the Bun bin directory is not on your PATH:');
    console.log('    export PATH="$HOME/.bun/bin:$PATH"');
    console.log('');
  }
}

main().catch((err) => {
  console.error('\n  Setup failed:', err?.message ?? err);
  process.exit(1);
});
