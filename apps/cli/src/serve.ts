import { loadOrCreateSecrets, pairingUrl, prodConfig, resolvePublicUrl } from '@podlet/config';
import { mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { writeDiscovery, removeDiscovery } from './discovery.ts';
import { openBrowser } from './open-browser.ts';
import { httpsUrlFor, printPairingBlock } from './pairing.ts';
import { isHeadless } from './service.ts';

export interface ServeOptions {
  ui: boolean;
  port?: number;
  /** Do not supervise the local Python agent core (when it runs elsewhere). */
  noCore?: boolean;
  /** Open the web UI in the browser once it is listening (default: true when ui is on). */
  open?: boolean;
}

interface AgentCoreHandle {
  kill(): void;
}

const repoRoot = resolve(import.meta.dir, '../../..');
const agentCoreDir = resolve(repoRoot, 'agent_core_py');
const AGENT_CORE_START_TIMEOUT_MS = 30_000;
const LAN_PROBE_TIMEOUT_MS = 1000;

/** Any HTTP response (even a 404) means something is already listening there. */
async function portAnswers(port: number): Promise<boolean> {
  try {
    await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(500) });
    return true;
  } catch {
    return false;
  }
}

function pythonExecutable(): { bin: string; venv: boolean } {
  const win = process.platform === 'win32';
  const venv = resolve(agentCoreDir, '.venv', win ? 'Scripts/python.exe' : 'bin/python');
  if (existsSync(venv)) return { bin: venv, venv: true };
  return { bin: win ? 'python' : 'python3', venv: false };
}

/** Can a request reach `url` within `timeoutMs`? Any HTTP response counts. */
async function reachable(url: string, timeoutMs: number): Promise<boolean> {
  try {
    await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    return true;
  } catch {
    return false;
  }
}

/**
 * Start the Python agent core (uvicorn) unless something already answers on
 * its port. The gateway talks to it at http://localhost:<pythonPort>, so a
 * serve that skipped it would boot a UI where every run fails on its first
 * model call — `podlet --start-ui` is meant to be the whole backend.
 */
async function startAgentCore(pythonPort: number, coreSecret: string): Promise<AgentCoreHandle | null> {
  if (await portAnswers(pythonPort)) {
    process.stderr.write(`[podlet] agent core already listening on 127.0.0.1:${pythonPort} — reusing it\n`);
    return null;
  }

  const { bin, venv } = pythonExecutable();
  if (!venv) {
    process.stderr.write(
      `[podlet] no venv at agent_core_py/.venv — run "bun run setup" once. ` +
      `Trying the system Python for the agent core...\n`,
    );
  }

  let child: ReturnType<typeof Bun.spawn>;
  try {
    child = Bun.spawn(
      [bin, '-m', 'uvicorn', 'main:app', '--host', '127.0.0.1', '--port', String(pythonPort)],
      {
        cwd: agentCoreDir,
        stdin: 'ignore',
        stdout: 'inherit',
        stderr: 'inherit',
        env: { ...process.env, PODLET_CORE_SECRET: coreSecret },
      },
    );
  } catch (err: any) {
    process.stderr.write(`[podlet] could not start the agent core: ${err?.message ?? err}\n`);
    return null;
  }

  const kill = () => {
    try { child.kill(); } catch { /* already gone */ }
  };

  const deadline = Date.now() + AGENT_CORE_START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      process.stderr.write(
        `[podlet] agent core exited with code ${child.exitCode} — runs will fail until it is up\n`,
      );
      return null;
    }
    if (await portAnswers(pythonPort)) {
      process.stderr.write(`[podlet] agent core listening on 127.0.0.1:${pythonPort}\n`);
      return { kill };
    }
    await new Promise((r) => setTimeout(r, 200));
  }

  process.stderr.write('[podlet] agent core did not answer within 30s — continuing without it\n');
  return { kill };
}

/**
 * Reachability self-probe. Loopback should always answer; when it does but the
 * advertised LAN/public URL does not, the usual cause is a host firewall and
 * the OS fix is printed exactly once. Prints nothing when the probe passes.
 */
async function selfProbe(localUrl: string, lanUrl: string, port: number): Promise<void> {
  if (!(await reachable(localUrl, LAN_PROBE_TIMEOUT_MS))) return;
  if (lanUrl === localUrl || (await reachable(lanUrl, LAN_PROBE_TIMEOUT_MS))) return;
  const fix =
    process.platform === 'linux'
      ? `sudo ufw allow ${port}/tcp`
      : 'allow Podlet through the firewall prompt (Windows Defender / macOS firewall)';
  process.stderr.write(
    `[podlet] ${lanUrl} is not reachable from other devices — the host firewall is probably blocking port ${port}. Fix: ${fix}\n`,
  );
}

/**
 * Boot the gateway in this process, supervising the Python agent core unless
 * `--no-core` was given. `--ui` opts into serving the monorepo web build
 * (apps/web/dist); plain serve is the headless gateway. A discovery file is
 * written once the server is listening so client commands can find it.
 */
export async function serveCommand(options: ServeOptions): Promise<never> {
  const config = options.port !== undefined ? { ...prodConfig, port: options.port } : prodConfig;

  const [{ default: AppContainer }, { createServer, cleanup }] = await Promise.all([
    import('../../gateway/src/runtime.ts'),
    import('../../gateway/src/server.ts'),
  ]);

  // The container opens its SQLite file before any other init step, so the
  // data directory has to exist first.
  await mkdir(config.podletDir, { recursive: true });

  const secrets = await loadOrCreateSecrets(config.podletDir);

  // Start the agent core while the gateway initializes — it takes a few
  // seconds to import litellm, and the gateway only needs it once a run is
  // launched.
  const corePromise = options.noCore
    ? Promise.resolve(null)
    : startAgentCore(config.pythonPort, secrets.coreSecret);

  const container = new AppContainer(config);
  await container.init();
  await createServer(container, { serveUi: options.ui });
  const core = await corePromise;

  const localUrl = `http://127.0.0.1:${config.port}`;
  const publicUrl = resolvePublicUrl(config);
  await writeDiscovery({ pid: process.pid, port: config.port, url: publicUrl });
  process.stderr.write(
    `[podlet] gateway listening at ${publicUrl}${options.ui ? ' (ui enabled)' : ''}\n`,
  );
  if (localUrl !== publicUrl) {
    process.stderr.write(`[podlet] local: ${localUrl}\n`);
  }
  await printPairingBlock(pairingUrl(publicUrl, secrets.token));

  // The switch is `server.https` in the config file, or `PODLET_HTTPS=1` —
  // which `podlet serve --https` (and `podlet service install --https`) sets.
  // The TLS listener runs on port + 1 of the same host; the phone needs this
  // line because it is the only address where the browser treats the page as a
  // secure context.
  const httpsEnabled = config.https === true || process.env.PODLET_HTTPS === '1';
  if (httpsEnabled) {
    const httpsUrl = httpsUrlFor(publicUrl, config.port + 1);
    process.stderr.write(`[podlet] https: ${httpsUrl}\n`);
    await printPairingBlock(pairingUrl(httpsUrl, secrets.token), undefined, 'pair this device (https)');
  }

  await selfProbe(localUrl, publicUrl, config.port);

  const headless = isHeadless();
  if (options.ui) {
    process.stderr.write(`UI: ${localUrl}\n`);
    if (options.open !== false && !headless) openBrowser(localUrl);
  }

  const shutdown = async () => {
    core?.kill();
    await removeDiscovery();
    await cleanup(container);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  // The listening server keeps the event loop alive; never resolve.
  await new Promise<never>(() => {});
  throw new Error('serve exited unexpectedly');
}
