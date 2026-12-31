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
  constructor(
    public readonly status: number,
    message: string,
    /** The parsed error body, when the gateway sent one beyond `message`. */
    public readonly data: unknown = null,
  ) {
    super(message);
    this.name = 'GatewayError';
  }
}

/** One entry of `GET /api/mcps/running`. */
export interface McpRunningEntry {
  tools: string[];
  kind: 'stdio' | 'http' | 'sse';
  authed: boolean;
  counts: { resources: number; resourceTemplates: number; prompts: number };
  url?: string;
}

/** The non-tool surfaces of one running server (`GET /api/mcps/:name/resources`). */
export interface McpSurfaces {
  resources: unknown[];
  resourceTemplates: unknown[];
  prompts: unknown[];
}

/** `POST /api/mcps/:name/auth` — either done, or a URL for the browser. */
export interface McpAuthResponse {
  authorized?: boolean;
  authorizeUrl?: string;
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

/**
 * True when `url`'s host is loopback (localhost, *.localhost, 127.x, [::1]).
 * Loopback targets stay tokenless; everything else needs the bearer token.
 */
export function isLoopbackTarget(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host === '[::1]' || host === '::1') return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

/** The gateway token from ~/.podlet/gateway.json, or null when unavailable. */
export async function readStoredToken(): Promise<string | null> {
  try {
    const file = Bun.file(discoveryPath());
    if (!(await file.exists())) return null;
    const data = (await file.json()) as { token?: unknown };
    return typeof data?.token === 'string' && data.token.length > 0 ? data.token : null;
  } catch {
    return null;
  }
}

export class GatewayClient {
  private token: string | null;

  constructor(public readonly baseUrl: string, token: string | null = null) {
    this.token = token;
  }

  /** Attach the bearer token (used after an async lookup in ensureGateway). */
  setToken(token: string | null): void {
    this.token = token;
  }

  private authHeaders(): Record<string, string> {
    if (this.token && !isLoopbackTarget(this.baseUrl)) {
      return { Authorization: `Bearer ${this.token}` };
    }
    return {};
  }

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
          ...this.authHeaders(),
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
      throw new GatewayError(res.status, fromBody ?? `HTTP ${res.status}`, data);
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

  /** Every stored MCP config, exactly as written in mcp.json (no placeholder resolved). */
  listMcps(): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>('GET', '/api/mcps/all');
  }

  /** Per-server load-time validation failures. */
  getMcpConfigErrors(): Promise<Record<string, string>> {
    return this.request<Record<string, string>>('GET', '/api/mcps/config-errors');
  }

  /** The currently connected MCP servers, keyed by server name. */
  listRunningMcps(): Promise<Record<string, McpRunningEntry>> {
    return this.request<Record<string, McpRunningEntry>>('GET', '/api/mcps/running');
  }

  getMcp(name: string): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>('GET', `/api/mcps/${encodeURIComponent(name)}`);
  }

  /** Resources, resource templates and prompts of one running server. */
  getMcpResources(name: string): Promise<McpSurfaces> {
    return this.request<McpSurfaces>('GET', `/api/mcps/${encodeURIComponent(name)}/resources`);
  }

  createMcp(name: string, config: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>('POST', '/api/mcps', { body: { name, config } });
  }

  deleteMcp(name: string, cascade = false): Promise<Record<string, unknown>> {
    const query = cascade ? '?cascade=true' : '';
    return this.request<Record<string, unknown>>(
      'DELETE',
      `/api/mcps/${encodeURIComponent(name)}${query}`,
    );
  }

  startMcp(name: string): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>('POST', `/api/mcps/${encodeURIComponent(name)}/start`);
  }

  stopMcp(name: string): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>('POST', `/api/mcps/${encodeURIComponent(name)}/stop`);
  }

  /** Begin the OAuth flow; finishes on its own or hands back an authorization URL. */
  authMcp(name: string): Promise<McpAuthResponse> {
    return this.request<McpAuthResponse>('POST', `/api/mcps/${encodeURIComponent(name)}/auth`);
  }
}

export function normalizeBaseUrl(url: string): string {
  const trimmed = url.replace(/\/+$/, '');
  return /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
}

export async function healthCheck(url: string, timeoutMs = 1000, token?: string | null): Promise<boolean> {
  try {
    const headers: Record<string, string> = {};
    if (token && !isLoopbackTarget(url)) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(`${url.replace(/\/+$/, '')}/v1/sessions`, {
      headers,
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

const NON_LOOPBACK_NO_TOKEN =
  'No gateway token found at ~/.podlet/gateway.json for this non-loopback ' +
  'gateway. Open the pairing URL printed by the host (it contains ' +
  '?pair=<token>), or copy the `token` from the host\'s ' +
  '~/.podlet/gateway.json into your own.';

/**
 * Resolve a live gateway: explicit --remote, else a healthy discovery file,
 * else spawn a detached headless gateway and wait (bounded) for it to answer.
 * Non-loopback targets are sent `Authorization: Bearer <token>` from
 * ~/.podlet/gateway.json; loopback targets stay tokenless.
 */
export async function ensureGateway(options: EnsureGatewayOptions = {}): Promise<GatewayHandle> {
  if (options.remote) {
    const url = normalizeBaseUrl(options.remote);
    const loopback = isLoopbackTarget(url);
    const token = loopback ? null : await readStoredToken();
    if (!loopback && !token) {
      throw new GatewayError(0, NON_LOOPBACK_NO_TOKEN);
    }
    if (!(await healthCheck(url, 1000, token))) {
      throw new GatewayError(0, `Gateway not reachable at ${url}`);
    }
    return { url, client: new GatewayClient(url, token), spawned: false };
  }

  const discovered = await readDiscovery();
  if (discovered) {
    const token = isLoopbackTarget(discovered.url) ? null : await readStoredToken();
    if (await healthCheck(discovered.url, 1000, token)) {
      return { url: discovered.url, client: new GatewayClient(discovered.url, token), spawned: false };
    }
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
    if (candidateUrl) {
      const token = isLoopbackTarget(candidateUrl) ? null : await readStoredToken();
      if (await healthCheck(candidateUrl, 1000, token)) {
        return { url: candidateUrl, client: new GatewayClient(candidateUrl, token), spawned: true };
      }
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
