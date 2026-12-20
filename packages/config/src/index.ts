import { join } from 'path';
import { homedir, hostname, networkInterfaces } from 'os';
import { chmod, mkdir } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import type { AppConfig, ConfigFile, ApprovalMode } from '@podlet/types';

export const APPROVAL_MODES: readonly ApprovalMode[] = [
  'auto-all',
  'ask',
  'deny-all',
];

export function isApprovalMode(value: unknown): value is ApprovalMode {
  return typeof value === 'string' && (APPROVAL_MODES as readonly string[]).includes(value);
}

/**
 * Resolve the effective approvals mode from a config file's `features` block.
 *
 * Precedence:
 *  - an explicit, valid `features.approvals` wins;
 *  - a present but invalid `features.approvals` falls back to `auto-all`;
 *  - anything else (missing) defaults to `auto-all`.
 */
export function resolveApprovalsMode(features?: ConfigFile['features']): ApprovalMode {
  const raw = features?.approvals;
  if (raw !== undefined) {
    return isApprovalMode(raw) ? raw : 'auto-all';
  }
  return 'auto-all';
}

export async function loadConfig(): Promise<AppConfig> {
  const podletDir = join(homedir(), '.podlet');
  const configPath = join(podletDir, 'config.json');

  let configFile: ConfigFile = {};

  try {
    const file = Bun.file(configPath);
    if (await file.exists()) {
      configFile = await file.json();
    }
  } catch {
    // Fallback to defaults if file is missing or invalid JSON
  }

  const port = configFile.server?.port ?? 3000;
  const pythonPort = configFile.server?.pythonPort ?? 8000;
  const webPort = configFile.server?.webPort ?? 3002;
  // Bind all interfaces by default. Loopback-only is no longer the default; the
  // gateway enforces bearer auth for every non-loopback caller.
  const host = configFile.server?.host ?? '0.0.0.0';
  const dbName = configFile.database?.path ?? 'podlet.db';
  const approvals = resolveApprovalsMode(configFile.features);
  const dbPath = join(podletDir, dbName);
  const publicUrl = configFile.server?.publicUrl;
  // HTTPS is on by default (the phone microphone needs a secure context).
  // An explicit `server.https: false` turns it off; PODLET_HTTPS=1 forces it on.
  const https = configFile.server?.https !== false || process.env.PODLET_HTTPS === '1';

  const llmApiUrl = process.env.LLM_SERVICE_HOST
    ? `http://${process.env.LLM_SERVICE_HOST}:${pythonPort}`
    : `http://localhost:${pythonPort}`;

  const corsOrigin = `http://localhost:${webPort}`;

  return {
    podletDir,
    dbName,
    dbPath,
    llmApiUrl,
    port,
    host,
    pythonPort,
    webPort,
    corsOrigin,
    approvals,
    publicUrl,
    https,
  };
}

export const prodConfig: AppConfig = await loadConfig();

//==============================
// NETWORK
// =============================

export interface NetworkInfo {
  lanUrls: string[];
  hostname: string;
}

/**
 * Every non-internal IPv4 address on this machine as `http://<addr>:<port>`.
 * Never throws: returns empty `lanUrls` when the interfaces cannot be read.
 */
export function getNetworkInfo(port = 3000): NetworkInfo {
  const urls: string[] = [];
  let name = '';
  try {
    name = hostname();
    const ifaces = networkInterfaces();
    for (const entries of Object.values(ifaces)) {
      for (const entry of entries ?? []) {
        if (entry.family === 'IPv4' && entry.internal === false) {
          urls.push(`http://${entry.address}:${port}`);
        }
      }
    }
  } catch {
    return { lanUrls: [], hostname: '' };
  }
  return { lanUrls: [...new Set(urls)], hostname: name };
}

/**
 * Build the pairing URL: base URL with `?pair=<token>` (or `&pair=` when the
 * base already carries a query string).
 */
export function pairingUrl(baseUrl: string, token: string): string {
  const base = baseUrl.replace(/\/+$/, '');
  const sep = base.includes('?') ? '&' : '/?';
  return `${base}${sep}pair=${encodeURIComponent(token)}`;
}

/**
 * The URL to advertise to clients: `server.publicUrl` when set, else the first
 * LAN address on the configured port, else loopback.
 */
export function resolvePublicUrl(config: AppConfig): string {
  if (config.publicUrl) return config.publicUrl;
  const lan = getNetworkInfo(config.port).lanUrls[0];
  if (lan) return lan;
  return `http://127.0.0.1:${config.port}`;
}

//==============================
// SECRETS
// =============================

export interface GatewaySecrets {
  token: string;
  coreSecret: string;
}

const SECRET_HEX_BYTES = 24;

function generateSecret(): string {
  return randomBytes(SECRET_HEX_BYTES).toString('hex');
}

function isUsableSecret(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{48}$/.test(value);
}

/**
 * Read ~/.podlet/gateway.json (or <podletDir>/gateway.json), creating and
 * persisting any missing secret. Never returns an empty string.
 *
 * The file is shared with the CLI, which stores discovery data (`pid`, `port`,
 * `url`) alongside the secrets, so this is a read-modify-write: unknown fields
 * are preserved and the file is only rewritten when a secret was missing or the
 * existing content was unusable. Invalid JSON is replaced rather than thrown.
 */
export async function loadOrCreateSecrets(podletDir: string): Promise<GatewaySecrets> {
  const secretsPath = join(podletDir, 'gateway.json');
  await mkdir(podletDir, { recursive: true });

  let data: Record<string, unknown> = {};
  let exists = false;
  let dirty = false;

  try {
    const file = Bun.file(secretsPath);
    exists = await file.exists();
    if (exists) {
      const parsed: unknown = await file.json();
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        data = parsed as Record<string, unknown>;
      } else {
        dirty = true;
      }
    }
  } catch {
    // Missing file or invalid JSON: start from an empty object and rewrite.
    data = {};
    dirty = true;
  }

  let token = isUsableSecret(data.token) ? data.token : undefined;
  let coreSecret = isUsableSecret(data.coreSecret) ? data.coreSecret : undefined;

  if (!token) {
    token = generateSecret();
    data.token = token;
    dirty = true;
  }

  if (!coreSecret) {
    coreSecret = generateSecret();
    data.coreSecret = coreSecret;
    dirty = true;
  }

  if (!exists || dirty) {
    await Bun.write(secretsPath, `${JSON.stringify(data, null, 2)}\n`);
    // Bun.write cannot set a mode, so lock the file down afterwards.
    await chmod(secretsPath, 0o600);
  }

  return { token, coreSecret };
}
