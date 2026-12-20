/**
 * One-command native setup for Podlet.
 *
 *   bun run setup              install everything, in one idempotent pass
 *   bun run setup --open-ui    also launch the UI in the browser when done
 *   bun run setup --no-ui      never launch the UI (default; overrides --open-ui)
 *   bun run setup --reset      also wipe ~/.podlet and re-seed it from the template
 *   bun run setup --no-build   skip the web UI build (apps/web/dist)
 *   bun run setup --no-link    skip `bun link` (do not put `podlet` on your PATH)
 *
 * What it does, in order:
 *   1. checks Bun; finds Python >= 3.10, or installs it automatically via uv
 *      (uv itself is fetched from astral.sh when missing — no manual step)
 *   2. installs JS workspace dependencies
 *   3. creates agent_core_py/.venv and installs requirements.txt
 *      (uv venv + `uv pip install` when uv is used, python -m venv + pip otherwise)
 *   4. seeds ~/.podlet from the repo's .podlet/ template (missing files only)
 *   5. bun-links apps/cli so `podlet` is on your PATH (unless --no-link)
 *   6. builds the web UI so `podlet --start-ui` serves the real app
 *   7. if --open-ui was passed, launches `podlet --start-ui` detached so the
 *      browser opens on the UI, then exits 0 (no UI launch by default)
 *
 * Safe to re-run at any time: existing config and keys in ~/.podlet are kept
 * unless you pass --reset.
 */
import { $ } from 'bun';
import { existsSync, cpSync, rmSync, renameSync } from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { loadOrCreateSecrets, pairingUrl, prodConfig, resolvePublicUrl } from '../packages/config/src/index.ts';
import { serviceCommand, isHeadless } from '../apps/cli/src/service.ts';
import { printPairingBlock } from '../apps/cli/src/pairing.ts';
import { openBrowser } from '../apps/cli/src/open-browser.ts';

const repoRoot = path.resolve(import.meta.dir, '..');
const podletDir = path.join(os.homedir(), '.podlet');
const isWin = process.platform === 'win32';
const venvDir = path.join(repoRoot, 'agent_core_py', '.venv');
const venvPython = isWin
  ? path.join(venvDir, 'Scripts', 'python.exe')
  : path.join(venvDir, 'bin', 'python');
const requirementsFile = path.join(repoRoot, 'agent_core_py', 'requirements.txt');

const flags = new Set(process.argv.slice(2));
const reset = flags.has('--reset');
const skipBuild = flags.has('--no-build');
const skipLink = flags.has('--no-link');
const openUi = flags.has('--open-ui') && !flags.has('--no-ui');

function step(message: string): void {
  console.log(`\n  ▸ ${message}`);
}
function ok(message: string): void {
  console.log(`    [ok] ${message}`);
}
function warn(message: string): void {
  console.error(`    [!] ${message}`);
}

type PythonInfo = { cmd: string; version: string };

/** Return the first python3/python on PATH that is >= 3.10, or null. */
async function findPython(): Promise<PythonInfo | null> {
  const candidates = isWin ? ['python', 'python3'] : ['python3', 'python'];
  for (const cmd of candidates) {
    try {
      const raw = (await $`${cmd} --version`.text()).trim();
      const m = raw.match(/(\d+)\.(\d+)/);
      if (m && (+m[1] > 3 || (+m[1] === 3 && +m[2] >= 10))) {
        return { cmd, version: raw };
      }
    } catch {
      // not installed / not runnable — try the next candidate
    }
  }
  return null;
}

/** The classic path: python -m venv + venv pip. */
async function setupPythonLegacy(pyCmd: string): Promise<void> {
  if (!existsSync(venvDir)) {
    await $`${pyCmd} -m venv ${venvDir}`.cwd(repoRoot);
  }
  const pip = isWin
    ? path.join(venvDir, 'Scripts', 'pip.exe')
    : path.join(venvDir, 'bin', 'pip');
  await $`${pip} install -r ${requirementsFile}`.cwd(repoRoot);
}

/**
 * Bootstrap Python without any manual step: ensure uv (fetch from astral.sh if
 * needed), install Python 3.12 with it, create the venv with uv and install
 * requirements with `uv pip`. Returns true on success, false on any failure so
 * the caller can fall back to the system-Python path with a warning.
 */
async function setupPythonWithUv(): Promise<boolean> {
  try {
    let uv = Bun.which('uv');
    if (!uv) {
      console.log('    installing uv (https://astral.sh/uv) ...');
      if (isWin) {
        await $`powershell -NoProfile -ExecutionPolicy ByPass -c "irm https://astral.sh/uv/install.ps1 | iex"`;
      } else {
        await $`sh -c ${'curl -LsSf https://astral.sh/uv/install.sh | sh'}`;
      }
      const uvBinDir = path.join(os.homedir(), '.local', 'bin');
      if (existsSync(uvBinDir)) {
        const current = process.env.PATH ?? '';
        if (!current.split(path.delimiter).includes(uvBinDir)) {
          process.env.PATH = uvBinDir + path.delimiter + current;
        }
      }
      const uvExe = path.join(uvBinDir, isWin ? 'uv.exe' : 'uv');
      uv = Bun.which('uv') ?? (existsSync(uvExe) ? uvExe : null);
      if (!uv) throw new Error('uv installer finished but uv was not found on PATH');
    }

    console.log('    fetching Python 3.12 via uv ...');
    await $`${uv} python install 3.12`.cwd(repoRoot);

    if (!existsSync(venvDir)) {
      await $`${uv} venv --python 3.12 ${venvDir}`.cwd(repoRoot);
    }
    await $`${uv} pip install --python ${venvPython} -r ${requirementsFile}`.cwd(repoRoot);
    return true;
  } catch (err: any) {
    const detail = err?.stderr ? String(err.stderr).trim() : (err?.message ?? String(err));
    warn(
      `automatic Python install via uv failed (tried: install uv from astral.sh, ` +
        `\`uv python install 3.12\`, \`uv venv\`, \`uv pip install\`). Reason: ${detail}`,
    );
    return false;
  }
}

async function main(): Promise<void> {
  console.log('\n╔════════════════════════════════════════╗');
  console.log('║            PODLET setup                ║');
  console.log('╚════════════════════════════════════════╝');

  // ── 1. Prerequisites ──────────────────────────────────
  step('Checking prerequisites');
  ok(`Bun ${Bun.version}`);

  // ── 2. JS dependencies ────────────────────────────────
  step('Installing JS dependencies');
  await $`bun install`.cwd(repoRoot);
  ok('workspace dependencies installed');

  // ── 3. Python agent core ──────────────────────────────
  step('Setting up the Python agent core');
  const systemPy = await findPython();
  if (systemPy) {
    ok(systemPy.version);
    await setupPythonLegacy(systemPy.cmd);
  } else {
    console.log('    no Python >= 3.10 on PATH — installing Python automatically (via uv) ...');
    const uvOk = await setupPythonWithUv();
    if (!uvOk) {
      warn('falling back to a system Python install; none was found on PATH yet.');
      const fallbackPy = await findPython();
      if (!fallbackPy) {
        console.error(
          `  [!] Python >= 3.10 not found and automatic installation failed. ` +
            `Install Python 3.10+ (https://www.python.org) and re-run.`,
        );
        process.exit(1);
      }
      ok(fallbackPy.version);
      await setupPythonLegacy(fallbackPy.cmd);
    }
  }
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

  // ── 7. Install + start the service, then open or print (opt-in) ──
  if (openUi) {
    step('Installing Podlet as a background service');
    // The unit definition runs `podlet serve --ui --no-open`; the core secret
    // is written into it by serviceCommand (from ~/.podlet/gateway.json).
    const installed = await serviceCommand('install');
    if (installed !== 0) {
      warn('service install failed — start it manually with: podlet serve --ui');
    } else {
      ok('service installed and started');
    }

    step('Opening the Podlet UI');
    const secrets = await loadOrCreateSecrets(podletDir);
    const publicUrl = resolvePublicUrl(prodConfig);
    if (isHeadless()) {
      // No display: the printed pairing URL + QR is the output.
      console.log(`    URL:  ${publicUrl}`);
      await printPairingBlock(pairingUrl(publicUrl, secrets.token), (t) => process.stdout.write(t));
    } else {
      openBrowser(publicUrl);
      ok(`UI at ${publicUrl}`);
    }
  }

  // ── Done ──────────────────────────────────────────────
  console.log('\n  Podlet is ready.\n');
  console.log('  Next steps:');
  console.log('    1. The Podlet UI opens in your browser — add a model and your API key in the');
  console.log('       Models panel (no .env editing needed).');
  console.log('    2. Manual start:  podlet --start-ui');
  console.log('       Headless run:  podlet run "hello"');
  console.log('');
  if (!skipLink) {
    const bunBin = path.join(process.env.BUN_INSTALL ?? path.join(os.homedir(), '.bun'), 'bin');
    const onPath = (process.env.PATH ?? '').split(path.delimiter).includes(bunBin);
    if (!onPath) {
      warn(`${bunBin} is not on your PATH, so the \`podlet\` command may not be found.`);
      if (isWin) {
        console.log('    PowerShell:  $env:Path = "' + bunBin + ';$env:Path"');
        console.log('    (or open a new terminal after reinstalling Bun)');
      } else {
        console.log(`    bash/zsh:    export PATH="${bunBin}:$PATH"`);
      }
      console.log('');
    }
  }
}

main().catch((err) => {
  console.error('\n  Setup failed:', err?.message ?? err);
  process.exit(1);
});
