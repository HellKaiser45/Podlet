import { join } from 'path';
import { homedir } from 'os';
import type { AppConfig, ConfigFile, ApprovalMode } from '@podlet/types';

export const APPROVAL_MODES: readonly ApprovalMode[] = [
  'auto-all',
  'ask',
  'auto-safe',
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
 *  - otherwise legacy `features.safemode === true` maps to `ask`;
 *  - anything else (missing) defaults to `auto-all`.
 */
export function resolveApprovalsMode(features?: ConfigFile['features']): ApprovalMode {
  const raw = features?.approvals;
  if (raw !== undefined) {
    return isApprovalMode(raw) ? raw : 'auto-all';
  }
  if (features?.safemode === true) {
    return 'ask';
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
  let host = configFile.server?.host ?? '127.0.0.1';
  const dbName = configFile.database?.path ?? 'podlet.db';
  const approvals = resolveApprovalsMode(configFile.features);
  const vision = {
    enabled: configFile.features?.vision?.enabled ?? true,
    max_images_per_call: configFile.features?.vision?.max_images_per_call ?? 4,
  };
  const dbPath = join(podletDir, dbName);

  const llmApiUrl = process.env.LLM_SERVICE_HOST
    ? `http://${process.env.LLM_SERVICE_HOST}:${pythonPort}`
    : `http://localhost:${pythonPort}`;

  let corsOrigin = `http://localhost:${webPort}`;

  // Docker overlay: override settings for container runtime without modifying config.json
  if (process.env.PODLET_DOCKER === '1') {
    host = '0.0.0.0';
    corsOrigin = 'http://localhost:3002';
  }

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
    vision,
  };
}

export const prodConfig: AppConfig = await loadConfig();
