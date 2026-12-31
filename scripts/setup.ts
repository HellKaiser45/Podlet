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
import {
  existsSync,
  cpSync,
  rmSync,
  renameSync,
  mkdtempSync,
  writeFileSync,
  lstatSync,
  readlinkSync,
  symlinkSync,
} from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import {
  bunBinCandidates,
  classifyCliLink,
  describeCliLink,
  directCliEntry,
  manualShimCommand,
  type CliLinkStatus,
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

/** True when the user's shell is very likely fish: its config dir exists. */
function hasFishConfig(): boolean {
  return !isWin && existsSync(path.join(os.homedir(), '.config', 'fish'));
}

/**
 * Print PATH instructions that actually work in the user's shell.
 *
 * The old code printed only `export PATH="...:$PATH"`, which is a syntax error
 * in fish — a fish user therefore read "[ok] podlet linked", got told to run
 * something their shell rejects, and then hit `fish: Unknown command: podlet`.
 * bash/zsh is still always shown: it is the fallback for every other unix shell.
 */
function printPathGuidance(dir: string): void {
  if (isWin) {
    console.log(`    PowerShell:  $env:Path = "${dir};$env:Path"`);
    console.log('    (or open a new terminal after reinstalling Bun)');
    return;
  }
  if (hasFishConfig()) {
    console.log(`    fish:        fish_add_path ${dir}`);
    console.log(`                 (persistent alternative: set -Ux PATH ${dir} $PATH)`);
  }
  console.log(`    bash/zsh:    export PATH="${dir}:$PATH"`);
}

/**
 * The copy-pasteable fish function for when PATH surgery still does not stick
 * (fish_add_path only affects the shell you run it in until you persist it).
 *
 * PRINTED ONLY: setup never executes this and never writes outside the repo —
 * the user copies the two lines if they want them.
 */
function printFishFallback(repoRoot: string): void {
  console.log('    bulletproof fish fallback (copy-paste these two lines):');
  console.log('      mkdir -p ~/.config/fish/functions');
  console.log(
    `      echo 'exec bun run ${repoRoot}/apps/cli/src/index.ts $argv' > ~/.config/fish/functions/podlet.fish`,
  );
}

/**
 * What is actually sitting at `<dir>/<shimName>`.
 *
 * `existsSync` alone cannot tell "no entry at all" from "stale symlink whose
 * target is gone" — both read as false — and those need different advice. So
 * lstat the entry and, for a symlink, readlink + check the target separately.
 */
type ShimProbe =
  | { found: 'none' }
  | { found: 'entry'; target: string | null; targetExists: boolean };

function probeShim(dir: string, shimName: string): ShimProbe {
  const p = path.join(dir, shimName);
  let st;
  try {
    st = lstatSync(p);
  } catch {
    return { found: 'none' };
  }
  if (!st.isSymbolicLink()) return { found: 'entry', target: null, targetExists: true };
  let target: string | null = null;
  try {
    target = readlinkSync(p);
  } catch {
    // unreadable link — treat as dangling, the manual command fixes it
  }
  return { found: 'entry', target, targetExists: existsSync(p) };
}

/**
 * Write the `podlet` shim ourselves, in the first candidate dir that lets us.
 *
 * `bun link` prints "Success! Registered @podlet/cli" for the package store and
 * is supposed to drop the bin shim next to it; when it does not (or left one
 * pointing nowhere), depending on it further is a dead end. A plain symlink to
 * `apps/cli/src/index.ts` is exactly what bun's own shim resolves to, so this
 * produces an equivalent command. Returns the dir it landed in, or null.
 */
function writeOwnShim(candidates: string[], shimName: string, entry: string): string | null {
  for (const dir of candidates) {
    if (!existsSync(dir)) continue;
    const dest = path.join(dir, shimName);
    try {
      // rmSync removes a dangling symlink (and a stale file) without following it.
      rmSync(dest, { force: true });
      symlinkSync(entry, dest, isWin ? 'file' : undefined);
      return dir;
    } catch {
      // EACCES / EPERM (or Windows without symlink privileges) — try the next dir
    }
  }
  return null;
}

/**
 * Probe the candidate dirs, create the shim ourselves when nothing usable is
 * there, then classify. Exported so a test can drive it against a temp dir
 * instead of running the whole installer.
 */
export function resolveCliLink(opts: {
  candidates: string[];
  shimName: string;
  entry: string;
  currentPath?: string;
  delimiter?: string;
  caseInsensitive?: boolean;
}): {
  status: CliLinkStatus;
  dir: string;
  danglingTarget: string | null;
  wroteOwnShim: string | null;
} {
  const { candidates, shimName, entry } = opts;
  const currentPath = opts.currentPath ?? process.env.PATH ?? '';
  const delimiter = opts.delimiter ?? path.delimiter;
  const caseInsensitive = opts.caseInsensitive ?? isWin;

  // lstat, not existsSync: a dangling symlink must be distinguishable from
  // "no shim at all".
  const probeAll = () => {
    let resolvedDir: string | null = null;
    let danglingDir: string | null = null;
    let danglingTarget: string | null = null;
    for (const dir of candidates) {
      const probe = probeShim(dir, shimName);
      if (probe.found === 'none') continue;
      if (probe.targetExists) resolvedDir = resolvedDir ?? dir;
      else if (danglingDir === null) {
        danglingDir = dir;
        danglingTarget = probe.target;
      }
    }
    return { resolvedDir, danglingDir, danglingTarget };
  };

  let { resolvedDir, danglingDir, danglingTarget } = probeAll();

  // `bun link` can exit 0 and register the package while writing no shim (or
  // a stale one). Do not depend on bun to fix it: write the symlink ourselves,
  // then re-probe so the verdict reflects the real filesystem.
  let wroteOwnShim: string | null = null;
  if (resolvedDir === null) {
    wroteOwnShim = writeOwnShim(candidates, shimName, entry);
    if (wroteOwnShim) ({ resolvedDir, danglingDir, danglingTarget } = probeAll());
  }

  const { status, dir } = classifyCliLink({
    candidates,
    shimDir: resolvedDir,
    danglingDir,
    currentPath,
    delimiter,
    caseInsensitive,
  });

  return { status, dir, danglingTarget, wroteOwnShim };
}

/**
 * The ONE place that decides and prints the CLI link status — step 5 calls it
 * and nothing else reports link trouble.
 *
 * Why a helper: the old code asserted `[ok] podlet linked` straight after
 * `bun link` AND re-derived BUN_INSTALL/bin + re-tested PATH at the end of
 * setup. `bun link` exiting 0 only proves the package was registered, so those
 * two places could both stay quiet while no `podlet` shim existed at all.
 *
 * `resolved` is Bun.which('podlet'); it only enriches the ok message, it never
 * overrides the verdict, which comes from the filesystem + classifyCliLink.
 *
 * PATH guidance is printed ONLY for 'not-on-path'. For a missing/dangling shim
 * the shim's directory is usually already on PATH (bun lives there), so
 * suggesting `fish_add_path` sent users to fix something that was not broken.
 */
function reportCliLink(
  status: CliLinkStatus,
  dir: string,
  details: {
    candidates: string[];
    repoRoot: string;
    resolved: string | null;
    danglingTarget?: string | null;
  },
): void {
  if (status === 'linked') {
    ok(`podlet linked (${dir})${details.resolved ? ` — resolves to ${details.resolved}` : ''}`);
    return;
  }

  const lines = describeCliLink({
    status,
    dir,
    candidates: details.candidates,
    danglingTarget: details.danglingTarget ?? null,
  });
  warn(lines[0] ?? '');
  for (const line of lines.slice(1)) console.log(`      ${line.trim()}`);

  if (status === 'not-on-path') {
    printPathGuidance(dir);
    if (hasFishConfig()) printFishFallback(details.repoRoot);
    return;
  }

  // Missing or dangling shim: the fix is creating the entry, not touching PATH.
  const entry = directCliEntry(details.repoRoot, isWin ? 'win32' : 'unix');
  if (dir) {
    console.log(
      `    create it yourself:  ${manualShimCommand(dir, isWin ? 'podlet.exe' : 'podlet', entry, isWin ? 'win32' : 'unix')}`,
    );
  }
  console.log(`    or re-link:          cd ${path.join(details.repoRoot, 'apps', 'cli')} && bun link`);
  if (hasFishConfig()) printFishFallback(details.repoRoot);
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

      // `bun link` exiting 0 only means @podlet/cli was registered in bun's
      // global store. It proves NOTHING about a `podlet` shim existing on disk
      // or about its directory being on PATH — asserting success here is how a
      // fish user was told "[ok] podlet linked" and then got
      // `fish: Unknown command: podlet`. So look for the real shim first.
      const candidates = bunBinCandidates(process.env, process.execPath, os.homedir());
      const shimName = isWin ? 'podlet.exe' : 'podlet';

      const { status, dir, danglingTarget, wroteOwnShim } = resolveCliLink({
        candidates,
        shimName,
        entry: directCliEntry(repoRoot, isWin ? 'win32' : 'unix'),
      });
      if (wroteOwnShim) {
        ok(`bun link left no usable \`podlet\` shim — setup wrote one at ${wroteOwnShim}`);
      }


      // Self-heal for the rest of THIS process: a later --open-ui launch shells
      // out to `podlet serve --ui`, which would fail exactly like the user's
      // shell did. A directory that does not exist is skipped — putting it on
      // PATH cannot make `podlet` resolve.
      if (status !== 'linked' && dir && existsSync(dir)) addToPath(dir);

      // Secondary confirmation only, never allowed to override the verdict —
      // hence it is passed as detail, not as the decision.
      reportCliLink(status, dir, {
        candidates,
        repoRoot,
        resolved: Bun.which('podlet'),
        danglingTarget,
      });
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
  // Link status was decided and printed once, in step 5 (reportCliLink). The
  // block that used to live here re-derived BUN_INSTALL/bin and re-ran a
  // hand-rolled `PATH.split(...).includes(...)` — it never looked for a shim, so
  // it stayed silent exactly when `podlet` was missing, and it duplicated the
  // warning step 5 now owns. All that is left to say is how to link later when
  // step 5 was skipped on purpose.
  if (skipLink) {
    console.log('  To put `podlet` on your PATH later:');
    console.log(`    cd ${path.join(repoRoot, 'apps', 'cli')} && bun link`);
    console.log('');
  }
}

if (import.meta.main) {
  main().catch((err) => {
    console.error('\n  Setup failed:', err?.message ?? err);
    process.exit(1);
  });
}
