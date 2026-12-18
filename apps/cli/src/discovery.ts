import { join } from 'node:path';
import { homedir } from 'node:os';
import { mkdir } from 'node:fs/promises';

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

export async function writeDiscovery(info: DiscoveryFile): Promise<void> {
  await mkdir(podletDir(), { recursive: true });
  await Bun.write(discoveryPath(), JSON.stringify(info, null, 2) + '\n');
}

export async function removeDiscovery(): Promise<void> {
  try {
    const file = Bun.file(discoveryPath());
    if (await file.exists()) await file.unlink();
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
