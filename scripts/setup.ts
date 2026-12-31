/**
 * One-command native setup for Podlet.
 *
 *   bun run setup              install everything, in one idempotent pass
 *   bun run setup --open-ui    also launch the UI in the browser when done
 *   bun run setup --no-ui      never launch the UI (default; overrides --open-ui)
 *   bun run setup --reset      also wipe ~/.podlet and re-seed it from the template
 *   bun run setup --no-build   skip the web UI build (apps/web/dist)
 *   bun run setup --no-link    skip `bun link` (do not put `podlet` on your PATH)
 *   bun run setup --no-node    skip installing Node.js (for `npx`); same as
 *                              setting PODLET_SKIP_NODE=1 in the environment
 *
 * What it does, in order:
 *   1. checks Bun; makes sure the CLI tools MCP servers spawn are present:
 *      `uv`/`uvx` (fetched from astral.sh when missing) and Node.js `npm`/`npx`
 *      (official prebuilt archive extracted under ~/.local/node or
 *      %LOCALAPPDATA%\node, never system-wide, never with sudo/Admin — skip
 *      with --no-node or PODLET_SKIP_NODE=1). Both steps warn and continue: a
 *      failed download never breaks the install.
 *   2. finds Python >= 3.10, or installs it automatically via uv
 *      (uv is already on PATH from step 1, so no manual step)
 *   3. installs JS workspace dependencies
 *   4. creates agent_core_py/.venv and installs requirements.txt
 *      (uv venv + `uv pip install` when uv is used, python -m venv + pip otherwise)
 *   5. seeds ~/.podlet from the repo's .podlet/ template (missing files only)
 *   6. bun-links apps/cli so `podlet` is on your PATH (unless --no-link)
 *   7. builds the web UI so `podlet --start-ui` serves the real app
 *   8. if --open-ui was passed, launches `podlet --start-ui` detached so the
 *      browser opens on the UI, then exits 0 (no UI launch by default)
 *
 * Safe to re-run at any time: existing config and keys in ~/.podlet are kept
 * unless you pass --reset.
 */
import { $ } from 'bun';
import { existsSync, cpSync, rmSync, renameSync, mkdtempSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import {
  looksLikeArchive,
  NODE_LTS_VERSION,
  nodeArchive,
  nodeBinDir,
  nodeDownloadUrl,
  nodeInstallDir,
  prependPath,
  uvBinDir,
} from './toolchain.ts';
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
const skipNode = flags.has('--no-node') || process.env.PODLET_SKIP_NODE === '1';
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

/** Prepend `dir` to process.env.PATH unless it is already there; true if changed. */
function addToPath(dir: string): boolean {
  const next = prependPath(process.env.PATH ?? '', dir, path.delimiter, isWin);
  if (next === null) return false;
  process.env.PATH = next;
  return true;
}

/** First line of `<cmd> <args...>` output, or a placeholder when it cannot run. */
async function toolVersion(cmdPath: string, args: string[]): Promise<string> {
  try {
    const raw = await $`${cmdPath} ${args}`.text();
    return raw.trim().split('\n')[0]?.trim() || 'unknown version';
  } catch {
    return 'unknown version';
  }
}

/** `uv` lives next to `uvx`; if uvx is not on PATH, derive the sibling path. */
function siblingUvx(uv: string): string {
  return uv.replace(/uv(\.exe)?$/, 'uvx$1');
}

/**
 * Make sure uv (and therefore uvx) is installed, whatever Python is present.
 * The shipped ~/.podlet/mcp.json spawns `uvx`, so uv is needed even on machines
 * that already have a system Python. Warn-and-continue: a failed download must
 * never break the install.
 */
async function ensureUv(): Promise<void> {
  const existing = Bun.which('uv');
  if (existing) {
    ok(`uv ${await toolVersion(existing, ['--version'])} (${existing})`);
    ok(`uvx -> ${Bun.which('uvx') ?? siblingUvx(existing)}`);
    return;
  }

  console.log('    uv/uvx not found — installing uv from https://astral.sh/uv ...');
  try {
    if (isWin) {
      await $`powershell -NoProfile -ExecutionPolicy ByPass -c "irm https://astral.sh/uv/install.ps1 | iex"`;
    } else {
      await $`sh -c ${'curl -LsSf https://astral.sh/uv/install.sh | sh'}`;
    }
  } catch (err: any) {
    const detail = err?.stderr ? String(err.stderr).trim() : (err?.message ?? String(err));
    warn(`could not install uv (stdio MCP servers that use \`uvx\` may not start): ${detail}`);
    return;
  }

  // The uv installer drops uv/uvx in ~/.local/bin on every platform (Windows
  // included) unless XDG_BIN_HOME points elsewhere.
  const binDir = uvBinDir(os.homedir());
  if (existsSync(binDir)) addToPath(binDir);
  const uvExe = path.join(binDir, isWin ? 'uv.exe' : 'uv');
  const uv = Bun.which('uv') ?? (existsSync(uvExe) ? uvExe : null);
  if (!uv) {
    warn(
      `uv installer finished but uv was not found in ${binDir} — ` +
        'stdio MCP servers that use `uvx` may not start',
    );
    return;
  }
  ok(`uv ${await toolVersion(uv, ['--version'])} (${uv})`);
  ok(`uvx -> ${Bun.which('uvx') ?? siblingUvx(uv)}`);
}

/**
 * Make sure Node.js (hence npm/npx) is available, user-local and without root:
 * download the official prebuilt archive from nodejs.org, check the bytes really
 * are an archive, extract it under ~/.local/node (unix) or %LOCALAPPDATA%\node
 * (Windows), and put its bin dir on PATH for the rest of setup.
 * Warn-and-continue; opt out with --no-node or PODLET_SKIP_NODE=1.
 */
async function ensureNode(): Promise<void> {
  if (skipNode) {
    warn(
      'skipped the Node.js/npx install (--no-node / PODLET_SKIP_NODE=1) — ' +
        'stdio MCP servers that use `npx` may not start',
    );
    return;
  }

  const existingNpx = Bun.which('npx');
  if (existingNpx) {
    const node = Bun.which('node');
    if (node) ok(`node ${await toolVersion(node, ['--version'])} (${node})`);
    ok(`npx -> ${existingNpx}`);
    return;
  }

  const home = os.homedir();
  const archive = nodeArchive(NODE_LTS_VERSION, process.platform, process.arch);
  if (!archive) {
    warn(
      `npx not found and nodejs.org publishes no prebuilt build for ` +
        `${process.platform}/${process.arch} — stdio MCP servers that use \`npx\` may not start. ` +
        'Install Node.js from https://nodejs.org and re-run.',
    );
    return;
  }

  const installDir = nodeInstallDir(process.platform, home, process.env);
  const binDir = nodeBinDir(process.platform, installDir);
  const url = nodeDownloadUrl(NODE_LTS_VERSION, archive);
  console.log(`    npx not found — installing Node.js ${NODE_LTS_VERSION} into ${installDir} ...`);

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'podlet-node-'));
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`GET ${url} failed: HTTP ${res.status}`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (!looksLikeArchive(bytes.subarray(0, 4), archive.kind)) {
      throw new Error(`${url} did not return a ${archive.kind} archive`);
    }
    const archivePath = path.join(tmpDir, archive.archiveName);
    writeFileSync(archivePath, bytes);

    if (isWin) {
      const expand = `Expand-Archive -LiteralPath '${archivePath}' -DestinationPath '${tmpDir}' -Force`;
      await $`powershell -NoProfile -ExecutionPolicy ByPass -Command ${expand}`;
    } else {
      await $`tar -xzf ${archivePath} -C ${tmpDir}`;
    }
    const extracted = path.join(tmpDir, archive.folder);
    if (!existsSync(extracted)) {
      throw new Error(`${archive.archiveName} did not contain ${archive.folder}/`);
    }

    cpSync(extracted, installDir, { recursive: true, force: true });
    addToPath(binDir);
    ok(`Node.js ${NODE_LTS_VERSION} installed at ${installDir}`);
    ok(`npx -> ${path.join(binDir, isWin ? 'npx.cmd' : 'npx')}`);
    if (isWin) {
      console.log(`    to keep it in new terminals:  $env:Path = "${binDir};$env:Path"`);
    } else {
      console.log(`    to keep it in new terminals:  export PATH="${binDir}:$PATH"`);
    }
  } catch (err: any) {
    const detail = err?.stderr ? String(err.stderr).trim() : (err?.message ?? String(err));
    warn(
      `could not install Node.js from nodejs.org (tried ${url}). Reason: ${detail}. ` +
        'stdio MCP servers that use `npx` may not start — install Node.js from https://nodejs.org and re-run.',
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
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
 * Bootstrap Python without any manual step: uv is already on PATH from step 1
 * (install it if somehow not), then install Python 3.12 with it, create the
 * venv with uv and install requirements with `uv pip`. Returns true on success,
 * false on any failure so the caller can fall back to the system-Python path
 * with a warning.
 */
async function setupPythonWithUv(): Promise<boolean> {
  try {
    if (!Bun.which('uv')) await ensureUv();
    const uv = Bun.which('uv');
    if (!uv) throw new Error('uv was not found on PATH');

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

  // ── 1b. The CLI tools MCP servers spawn ───────────────
  // The shipped ~/.podlet/mcp.json runs `uvx` and `bunx`, and users add servers
  // that run `npx`. bunx comes with Bun, so make sure uv and Node are on PATH
  // before anything else could need them. Both steps warn and continue.
  step('Installing MCP server tools (uv/uvx, Node/npx)');
  await ensureUv();
  await ensureNode();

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
