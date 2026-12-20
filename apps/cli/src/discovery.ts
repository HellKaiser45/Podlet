import { join } from 'node:path';
import { homedir } from 'node:os';
import { chmod, mkdir } from 'node:fs/promises';

export interface DiscoveryFile {
  pid: number;
  port: number;
  url: string;
}

/** Same data directory as @podlet/config: ~/.podlet. */
export function podletDir(): string {
  return join(homedir(), '.podlet');
}

export function discoveryPath(): string {
  return join(podletDir(), 'gateway.json');
}

/** Whole gateway.json as an object ({} when missing/invalid). Never throws. */
async function readRaw(): Promise<Record<string, unknown>> {
  try {
    const file = Bun.file(discoveryPath());
    if (!(await file.exists())) return {};
    const parsed: unknown = await file.json();
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Missing or invalid JSON: treat as empty.
  }
  return {};
}

/** Lock the file down after writing; best effort. */
async function lockDown(path: string): Promise<void> {
  try {
    await chmod(path, 0o600);
  } catch {
    // Best effort: the secrets owner already sets 0600.
  }
}

export async function readDiscovery(): Promise<DiscoveryFile | null> {
  try {
    const file = Bun.file(discoveryPath());
    if (!(await file.exists())) return null;
    const data = (await file.json()) as Partial<DiscoveryFile>;
    if (typeof data?.pid !== 'number' || typeof data?.port !== 'number' || typeof data?.url !== 'string') {
      return null;
    }
    return { pid: data.pid, port: data.port, url: data.url };
  } catch {
    return null;
  }
}

/**
 * Write the discovery fields into ~/.podlet/gateway.json. The same file holds
 * the gateway `token` and `coreSecret` (owned by @podlet/config), so this is a
 * read-modify-write: unknown fields are preserved.
 */
export async function writeDiscovery(info: DiscoveryFile): Promise<void> {
  await mkdir(podletDir(), { recursive: true });
  const data = await readRaw();
  data.pid = info.pid;
  data.port = info.port;
  data.url = info.url;
  const path = discoveryPath();
  await Bun.write(path, JSON.stringify(data, null, 2) + '\n');
  await lockDown(path);
}

/**
 * Clear the discovery fields on shutdown. The secrets in the same file are
 * kept; the file is only unlinked when nothing else is left in it.
 */
export async function removeDiscovery(): Promise<void> {
  const path = discoveryPath();
  try {
    const data = await readRaw();
    delete data.pid;
    delete data.port;
    delete data.url;
    if (Object.keys(data).length === 0) {
      const file = Bun.file(path);
      if (await file.exists()) await file.unlink();
      return;
    }
    await Bun.write(path, JSON.stringify(data, null, 2) + '\n');
    await lockDown(path);
  } catch {
    // Best effort: a stale file is handled by the health check.
  }
}

/** Configured gateway port from ~/.podlet/config.json, defaulting to 3000. */
export async function configuredPort(): Promise<number> {
  try {
    const file = Bun.file(join(podletDir(), 'config.json'));
    if (await file.exists()) {
      const config = (await file.json()) as { server?: { port?: number } };
      if (typeof config?.server?.port === 'number') return config.server.port;
    }
  } catch {
    // Fall through to the default.
  }
  return 3000;
}
