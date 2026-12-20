import { chmod, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { userInfo } from 'node:os';
import { loadOrCreateSecrets, pairingUrl, prodConfig, resolvePublicUrl } from '@podlet/config';
import { podletDir, readDiscovery } from './discovery.ts';
import { httpsUrlFor } from './pairing.ts';
import { EXIT_GENERAL_ERROR, EXIT_OK, EXIT_USAGE } from './exit.ts';

export const SERVICE_LABEL = 'com.podlet.gateway';
export const SERVICE_NAME = 'podlet.service';
const repoRoot = resolve(import.meta.dir, '../../..');

export function logPath(home: string = process.env.HOME ?? ''): string {
  return join(home, '.podlet', 'logs', 'gateway.log');
}

/**
 * True when there is no display server to open a browser on: Linux/BSD with
 * neither DISPLAY nor WAYLAND_DISPLAY. macOS and Windows always have a GUI.
 */
export function isHeadless(
  env: Record<string, string | undefined> = process.env,
  platform: string = process.platform,
): boolean {
  if (platform === 'win32' || platform === 'darwin') return false;
  return !env.DISPLAY && !env.WAYLAND_DISPLAY;
}

export interface ServiceSpec {
  platform: string;
  /** User home directory (the unit lives under it — never a system path). */
  home: string;
  cwd: string;
  /** The serve command, argv form (executable first). */
  command: string[];
  env: Record<string, string>;
  logPath: string;
  /** Serve TLS on port + 1 too (the unit carries PODLET_HTTPS=1). */
  https?: boolean;
}

/** Where the per-user unit file lives on each platform. */
export function serviceFilePath(spec: ServiceSpec): string {
  switch (spec.platform) {
    case 'darwin':
      return join(spec.home, 'Library', 'LaunchAgents', `${SERVICE_LABEL}.plist`);
    case 'win32':
      return join(
        spec.home,
        'AppData',
        'Roaming',
        'Microsoft',
        'Windows',
        'Start Menu',
        'Programs',
        'Startup',
        'podlet-gateway.cmd',
      );
    default:
      return join(spec.home, '.config', 'systemd', 'user', SERVICE_NAME);
  }
}

function systemdQuote(arg: string): string {
  if (!/[\s"'\\]/.test(arg)) return arg;
  return `"${arg.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * A systemd `Environment="KEY=value"` line. The whole assignment is quoted, so
 * a PATH full of colons needs no extra escaping; the only characters that must
 * be escaped inside the quotes are backslash and double quote.
 */
function systemdEnvLine(key: string, value: string): string {
  const assignment = `${key}=${value}`.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `Environment="${assignment}"`;
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function cmdQuote(arg: string): string {
  return `"${arg.replace(/"/g, '""')}"`;
}

/** The content of the per-user unit file for `spec.platform`. */
export function serviceFileContent(spec: ServiceSpec): string {
  const envEntries = Object.entries(spec.env);

  if (spec.platform === 'darwin') {
    const args = spec.command.map((a) => `      <string>${xmlEscape(a)}</string>`).join('\n');
    const envs = envEntries
      .map(
        ([k, v]) =>
          `      <key>${xmlEscape(k)}</key>\n      <string>${xmlEscape(v)}</string>`,
      )
      .join('\n');
    return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>Label</key>
    <string>${xmlEscape(SERVICE_LABEL)}</string>
    <key>ProgramArguments</key>
    <array>
${args}
    </array>
    <key>WorkingDirectory</key>
    <string>${xmlEscape(spec.cwd)}</string>
    <key>EnvironmentVariables</key>
    <dict>
${envs}
    </dict>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>StandardOutPath</key>
    <string>${xmlEscape(spec.logPath)}</string>
    <key>StandardErrorPath</key>
    <string>${xmlEscape(spec.logPath)}</string>
  </dict>
</plist>
`;
  }

  if (spec.platform === 'win32') {
    const envLines = envEntries.map(([k, v]) => `set "${k}=${v}"`).join('\r\n');
    return [
      '@echo off',
      'rem Podlet gateway — installed by `podlet service install`',
      envLines,
      `cd /d ${cmdQuote(spec.cwd)}`,
      `${spec.command.map(cmdQuote).join(' ')} >> ${cmdQuote(spec.logPath)} 2>&1`,
      '',
    ].join('\r\n');
  }

  // Linux (and other systemd user installs).
  const envLines = envEntries.map(([k, v]) => systemdEnvLine(k, v)).join('\n');
  return `[Unit]
Description=Podlet gateway
After=network-online.target

[Service]
Type=simple
WorkingDirectory=${spec.cwd}
${envLines}
ExecStart=${spec.command.map(systemdQuote).join(' ')}
StandardOutput=append:${spec.logPath}
StandardError=append:${spec.logPath}
Restart=on-failure
RestartSec=2

[Install]
WantedBy=default.target
`;
}

/**
 * Directories where the installer puts user-local tools (uv, bun, node). The
 * gateway spawns MCP servers as child processes, so these must be on the
 * service's PATH or `uvx` / `bunx` / `npx` are unresolvable under systemd (its
 * default PATH is minimal). Windows has no `~`, so LOCALAPPDATA stands in for
 * the Node dir.
 */
export function userLocalToolDirs(platform: string, home: string): string[] {
  if (platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA ?? join(home, 'AppData', 'Local');
    return [join(localAppData, 'node'), join(home, '.bun', 'bin'), join(home, '.local', 'bin')];
  }
  return [join(home, '.local', 'bin'), join(home, '.bun', 'bin'), join(home, '.local', 'node', 'bin')];
}

/**
 * The PATH written into the service file: the current PATH with the user-local
 * tool dirs prepended, skipping any that are already there. `home` is expanded
 * into the dirs because systemd does not expand `~` in Environment=.
 */
export function servicePathEnv(
  platform: string,
  home: string,
  currentPath: string = process.env.PATH ?? '',
): string {
  const sep = platform === 'win32' ? ';' : ':';
  const existing = currentPath.split(sep).filter((p) => p.length > 0);
  const missing = userLocalToolDirs(platform, home).filter((dir) => !existing.includes(dir));
  return [...missing, ...existing].join(sep);
}

export interface ServiceOptions {
  home?: string;
  /** Command override (tests). Defaults to the podlet CLI serve command. */
  command?: string[];
  /** Platform override (tests). Defaults to process.platform. */
  platform?: string;
  /** Secret override (tests). Defaults to the persisted core secret. */
  coreSecret?: string;
  /** Install the unit with the HTTPS listener on (default false). */
  https?: boolean;
  /** PATH override (tests). Defaults to process.env.PATH. */
  path?: string;
}

async function buildSpec(options: ServiceOptions = {}): Promise<ServiceSpec> {
  const platform = options.platform ?? process.platform;
  const home = options.home ?? (await import('node:os')).homedir();
  const dir = options.home ? join(home, '.podlet') : podletDir();
  const secrets = options.coreSecret
    ? { coreSecret: options.coreSecret }
    : await loadOrCreateSecrets(dir);
  const command =
    options.command ?? [process.execPath, join(repoRoot, 'apps', 'cli', 'src', 'index.ts'), 'serve', '--ui', '--no-open'];
  const https = options.https === true;
  const env: Record<string, string> = { PODLET_CORE_SECRET: secrets.coreSecret };
  if (https) env.PODLET_HTTPS = '1';
  env.PATH = servicePathEnv(platform, home, options.path ?? process.env.PATH ?? '');
  return {
    platform,
    home,
    cwd: repoRoot,
    command,
    env,
    logPath: join(dir, 'logs', 'gateway.log'),
    https,
  };
}

function whichOrNull(bin: string): string | null {
  return Bun.which(bin) ?? null;
}

async function run(cmd: string[]): Promise<{ ok: boolean; output: string }> {
  try {
    const proc = Bun.spawn(cmd, { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
    const code = await proc.exited;
    const out = `${await new Response(proc.stdout).text()}${await new Response(proc.stderr).text()}`.trim();
    return { ok: code === 0, output: out };
  } catch (err: any) {
    return { ok: false, output: err?.message ?? String(err) };
  }
}

function out(text: string): void {
  process.stdout.write(`${text}\n`);
}
function err(text: string): void {
  process.stderr.write(`${text}\n`);
}

function missingCommandHint(platform: string, cmd: string): string {
  if (platform === 'darwin') {
    return `[podlet] "${cmd}" was not found — macOS service control needs launchctl (part of macOS).`;
  }
  return (
    `[podlet] "${cmd}" was not found — this install needs systemd user units ` +
    `(systemctl) on Linux. Start the gateway manually with "podlet serve --ui".`
  );
}

async function install(spec: ServiceSpec): Promise<number> {
  const path = serviceFilePath(spec);
  await mkdir(dirname(path), { recursive: true });
  await mkdir(dirname(spec.logPath), { recursive: true });

  if (spec.platform === 'win32') {
    await Bun.write(path, serviceFileContent(spec));
    out(`[podlet] installed Startup entry: ${path}`);
    out('[podlet] it runs at next login; start it now with: podlet serve --ui');
    return EXIT_OK;
  }

  if (spec.platform === 'darwin') {
    const launchctl = whichOrNull('launchctl');
    if (!launchctl) {
      err(missingCommandHint(spec.platform, 'launchctl'));
      return EXIT_GENERAL_ERROR;
    }
    await Bun.write(path, serviceFileContent(spec));
    await chmod(path, 0o644);
    const loaded = await run([launchctl, 'load', '-w', path]);
    if (!loaded.ok) {
      err(`[podlet] launchctl load failed: ${loaded.output}`);
      return EXIT_GENERAL_ERROR;
    }
    out(`[podlet] installed LaunchAgent: ${path}`);
    return EXIT_OK;
  }

  const systemctl = whichOrNull('systemctl');
  if (!systemctl) {
    err(missingCommandHint(spec.platform, 'systemctl'));
    return EXIT_GENERAL_ERROR;
  }
  await Bun.write(path, serviceFileContent(spec));
  await chmod(path, 0o644);

  for (const args of [
    ['--user', 'daemon-reload'],
    ['--user', 'enable', SERVICE_NAME],
    ['--user', 'start', SERVICE_NAME],
  ]) {
    const res = await run([systemctl, ...args]);
    if (!res.ok) {
      err(`[podlet] systemctl ${args.join(' ')} failed: ${res.output}`);
      return EXIT_GENERAL_ERROR;
    }
  }

  const loginctl = whichOrNull('loginctl');
  if (loginctl) {
    let user = '';
    try {
      user = userInfo().username;
    } catch {
      user = process.env.USER ?? '';
    }
    const linger = user
      ? await run([loginctl, 'enable-linger', user])
      : { ok: false, output: 'no username' };
    if (!linger.ok) {
      err(
        `[podlet] warning: could not enable linger (${linger.output}); ` +
          `the gateway starts at login but stops when you log out.`,
      );
    }
  }
  out(`[podlet] installed systemd user unit: ${path}`);
  return EXIT_OK;
}

async function uninstall(spec: ServiceSpec): Promise<number> {
  const path = serviceFilePath(spec);

  if (spec.platform === 'win32') {
    try {
      if (existsSync(path)) await Bun.file(path).unlink();
      out(`[podlet] removed Startup entry: ${path}`);
      return EXIT_OK;
    } catch (e: any) {
      err(`[podlet] could not remove ${path}: ${e?.message ?? e}`);
      return EXIT_GENERAL_ERROR;
    }
  }

  if (spec.platform === 'darwin') {
    const launchctl = whichOrNull('launchctl');
    if (!launchctl) {
      err(missingCommandHint(spec.platform, 'launchctl'));
      return EXIT_GENERAL_ERROR;
    }
    if (existsSync(path)) await run([launchctl, 'unload', '-w', path]);
    if (existsSync(path)) await Bun.file(path).unlink();
    out(`[podlet] removed LaunchAgent: ${path}`);
    return EXIT_OK;
  }

  const systemctl = whichOrNull('systemctl');
  if (!systemctl) {
    err(missingCommandHint(spec.platform, 'systemctl'));
    return EXIT_GENERAL_ERROR;
  }
  await run([systemctl, '--user', 'stop', SERVICE_NAME]);
  await run([systemctl, '--user', 'disable', SERVICE_NAME]);
  if (existsSync(path)) await Bun.file(path).unlink();
  await run([systemctl, '--user', 'daemon-reload']);
  out(`[podlet] removed systemd user unit: ${path}`);
  return EXIT_OK;
}

async function isRunning(spec: ServiceSpec): Promise<boolean> {
  if (spec.platform === 'win32') {
    const info = await readDiscovery();
    if (!info) return false;
    try {
      await fetch(`${info.url}/v1/sessions`, { signal: AbortSignal.timeout(1000) });
      return true;
    } catch {
      return false;
    }
  }
  if (spec.platform === 'darwin') {
    const launchctl = whichOrNull('launchctl');
    if (!launchctl) return false;
    const res = await run([launchctl, 'list', SERVICE_LABEL]);
    return res.ok;
  }
  const systemctl = whichOrNull('systemctl');
  if (!systemctl) return false;
  const res = await run([systemctl, '--user', 'is-active', SERVICE_NAME]);
  return res.ok && res.output.trim() === 'active';
}

async function status(spec: ServiceSpec): Promise<number> {
  if (spec.platform !== 'win32') {
    const bin = spec.platform === 'darwin' ? 'launchctl' : 'systemctl';
    if (!whichOrNull(bin)) {
      err(missingCommandHint(spec.platform, bin));
      return EXIT_GENERAL_ERROR;
    }
  }

  const config = prodConfig;
  const publicUrl = resolvePublicUrl(config);
  const secrets = await loadOrCreateSecrets(join(spec.home, '.podlet'));
  const running = await isRunning(spec);

  out(`service:     ${running ? 'running' : 'stopped'}`);
  out(`unit:        ${serviceFilePath(spec)}`);
  out(`url:         ${publicUrl}`);
  out(`pairing url: ${pairingUrl(publicUrl, secrets.token)}`);
  if (spec.https) {
    out(`https url:   ${httpsUrlFor(publicUrl, config.port + 1)}`);
  }
  out(`log:         ${spec.logPath}`);
  return EXIT_OK;
}

export interface ServiceCommandOptions extends ServiceOptions {}

/** `podlet service install|status|uninstall`. */
export async function serviceCommand(sub: string, options: ServiceCommandOptions = {}): Promise<number> {
  if (!['install', 'status', 'uninstall'].includes(sub)) {
    err(`Usage error: unknown service subcommand: ${sub} (expected install|status|uninstall)`);
    return EXIT_USAGE;
  }

  let spec: ServiceSpec;
  try {
    spec = await buildSpec(options);
  } catch (e: any) {
    err(`[podlet] could not prepare the service definition: ${e?.message ?? e}`);
    return EXIT_GENERAL_ERROR;
  }

  if (sub === 'install') return install(spec);
  if (sub === 'uninstall') return uninstall(spec);
  return status(spec);
}

export { logPath as serviceLogPath };
