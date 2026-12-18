import type { ApprovalMode, CliEvent, CliResultRecord, RunStatus } from '@podlet/types';
import {
  configuredPort,
  discoveryPath,
  podletDir,
  readDiscovery,
  type DiscoveryFile,
} from './discovery.ts';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

export class GatewayError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = 'GatewayError';
  }
}

export interface CreateRunInput {
  prompt: string;
  agentId?: string;
  sessionId?: string;
  approvalMode?: ApprovalMode;
  interactive?: boolean;
}

export interface CreateRunResponse {
  runId: string;
  sessionId: string;
}

export interface SessionSummary {
  id: string;
  preview: string | null;
  label: string | null;
  createdAt: string | null;
  state: string | null;
  waitingFor: string | null;
  latestRunId: string | null;
}

export interface RunStatusView {
  runId: string;
  sessionId: string;
  agentId: string;
  state: string;
  startedAt?: string | null;
  endedAt?: string | null;
  numTurns?: number;
  source?: string;
  waitingFor?: string | null;
  result?: CliResultRecord;
  error?: string;
}

export class GatewayClient {
  constructor(public readonly baseUrl: string) {}

  private async request<T>(
    method: string,
    path: string,
    options: { body?: unknown; headers?: Record<string, string> } = {},
  ): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers: {
          ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...(options.headers ?? {}),
        },
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new GatewayError(0, `Cannot reach gateway at ${this.baseUrl}: ${message}`);
    }

    const text = await res.text();
    let data: unknown = null;
    if (text.length > 0) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }

    if (!res.ok) {
      const fromBody =
        data && typeof data === 'object'
          ? ((data as { message?: string; error?: string }).message ??
            (data as { error?: string }).error)
          : undefined;
      throw new GatewayError(res.status, fromBody ?? `HTTP ${res.status}`);
    }

    return data as T;
  }

  createRun(input: CreateRunInput, idempotencyKey?: string): Promise<CreateRunResponse> {
    return this.request<CreateRunResponse>('POST', '/v1/runs', {
      body: input,
      headers: idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : undefined,
    });
  }

  listSessions(): Promise<SessionSummary[]> {
    return this.request<SessionSummary[]>('GET', '/v1/sessions');
  }

  exportSession(id: string): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>('GET', `/v1/sessions/${encodeURIComponent(id)}/export`);
  }

  deleteSession(id: string): Promise<{ id: string; deletedRuns: number }> {
    return this.request<{ id: string; deletedRuns: number }>('DELETE', `/v1/sessions/${encodeURIComponent(id)}`);
  }

  listRuns(sessionId?: string): Promise<RunStatusView[]> {
    const query = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : '';
    return this.request<RunStatusView[]>('GET', `/v1/runs${query}`);
  }

  getRun(id: string): Promise<RunStatusView> {
    return this.request<RunStatusView>('GET', `/v1/runs/${encodeURIComponent(id)}`);
  }

  postDecision(
    runId: string,
    decision: Record<string, { approved: boolean; feedback?: string }>,
  ): Promise<unknown> {
    return this.request('POST', `/v1/runs/${encodeURIComponent(runId)}/decision`, { body: { decision } });
  }

  interrupt(runId: string): Promise<unknown> {
    return this.request('POST', `/v1/runs/${encodeURIComponent(runId)}/interrupt`);
  }

  listAgents(): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>('GET', '/api/agents/all');
  }
}

export function normalizeBaseUrl(url: string): string {
  const trimmed = url.replace(/\/+$/, '');
  return /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
}

export async function healthCheck(url: string, timeoutMs = 1000): Promise<boolean> {
  try {
    const res = await fetch(`${url.replace(/\/+$/, '')}/v1/sessions`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export interface GatewayHandle {
  url: string;
  client: GatewayClient;
  spawned: boolean;
}

export interface EnsureGatewayOptions {
  remote?: string;
  spawnTimeoutMs?: number;
}

const SPAWN_TIMEOUT_MS = 20_000;
const SPAWN_POLL_MS = 200;

/**
 * Resolve a live gateway: explicit --remote, else a healthy discovery file,
 * else spawn a detached headless gateway and wait (bounded) for it to answer.
 */
export async function ensureGateway(options: EnsureGatewayOptions = {}): Promise<GatewayHandle> {
  if (options.remote) {
    const url = normalizeBaseUrl(options.remote);
    if (!(await healthCheck(url))) {
      throw new GatewayError(0, `Gateway not reachable at ${url}`);
    }
    return { url, client: new GatewayClient(url), spawned: false };
  }

  const discovered = await readDiscovery();
  if (discovered && (await healthCheck(discovered.url))) {
    return { url: discovered.url, client: new GatewayClient(discovered.url), spawned: false };
  }

  const spawned = await spawnGateway();
  if (await healthCheck(spawned.url)) {
    return { url: spawned.url, client: new GatewayClient(spawned.url), spawned: true };
  }

  const timeoutMs = options.spawnTimeoutMs ?? SPAWN_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const info = await readDiscovery();
    const candidateUrl = info?.url ?? spawned.url;
    if (candidateUrl && (await healthCheck(candidateUrl))) {
      return { url: candidateUrl, client: new GatewayClient(candidateUrl), spawned: true };
    }
    await Bun.sleep(SPAWN_POLL_MS);
  }

  throw new GatewayError(
    0,
    `Timed out after ${Math.round(timeoutMs / 1000)}s waiting for a gateway to start (discovery file: ${discoveryPath()})`,
  );
}

/** Launch `podlet serve` (headless) detached and return the URL it should serve. */
async function spawnGateway(): Promise<DiscoveryFile> {
  const entry = join(import.meta.dir, 'index.ts');
  const logDir = join(podletDir(), 'logs');
  await mkdir(logDir, { recursive: true }).catch(() => {});
  const logFile = Bun.file(join(logDir, 'gateway.log'));

  const child = Bun.spawn([process.execPath, entry, 'serve'], {
    stdin: 'ignore',
    stdout: logFile,
    stderr: logFile,
    env: { ...process.env },
  });
  child.unref();

  const port = await configuredPort();
  const host = '127.0.0.1';
  return { pid: child.pid, port, url: `http://${host}:${port}` };
}
