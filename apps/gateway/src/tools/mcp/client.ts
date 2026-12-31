import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js'
import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js'
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js'
import type {
  ChatCompletionTool,
} from 'openai/resources/chat/completions';
import { LiteLLMMessage, MCPConfig, MCPInstance } from "../../types";
import { join } from "path";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import { SerialQueue } from "../../utils/serial-queue";
import { McpConfigError, normalizeMcpConfig, type NormalizedMcpConfig } from './config';
import { fetchResourcesAndPrompts } from './resources';
import { resolveHeaders } from './headers';
import { SecretsManager } from '../../system/secrets';
import { MCP_TRANSPORT_FALLBACK, createAuthProvider, createMcpTransport, isWrongTransportError } from './transport';
import { findOAuthServerByState, getOAuthProvider, oauthRedirectUrl } from './oauth';

/** The hint subset of a tool's annotations we surface to the model. */
type ToolHints = {
  readOnlyHint?: boolean
  destructiveHint?: boolean
  idempotentHint?: boolean
  openWorldHint?: boolean
}

const HINT_LABELS: Array<[keyof ToolHints, string]> = [
  ['readOnlyHint', 'read-only'],
  ['destructiveHint', 'destructive'],
  ['idempotentHint', 'idempotent'],
  ['openWorldHint', 'open-world'],
]

/**
 * A virtual-root path token (`artifacts/...` or `workspace/...`) embedded in a
 * larger string, e.g. inside a command line ("screenshot --path artifacts/x.jpg").
 * The token must start at the string start or right after whitespace, a quote,
 * `=`, `:`, `(`, `,` or `[`; those boundary characters are captured and kept
 * verbatim. `/` is deliberately NOT a boundary, otherwise an already-absolute
 * host path ("<runRoot>/artifacts/x.jpg") would be rewritten a second time, and
 * neither is a path continuation (letters, digits, `_`, `-`, `.`), so
 * "notartifacts/x" is left alone. An optional leading `./` is dropped.
 */
const VIRTUAL_PATH_TOKEN = /(^|[\s"'=:(,\[])(?:\.\/)?((?:artifacts|workspace)\/[^\s"'`()\[\],]*)/g

/**
 * MCP servers are child processes started with the gateway's cwd, not the run
 * root, so a relative virtual path ("artifacts/x.png") would point outside the
 * run. Rewrite every virtual-root token to an absolute host path before the
 * call, keeping the surrounding text and boundary character untouched. This is
 * idempotent: the rewritten host path is no longer preceded by a boundary, so a
 * second pass leaves it unchanged.
 *
 * STDIO-ONLY: applied only to stdio servers. A remote server is not a child
 * process, cannot read this machine's filesystem, and gets the argument string
 * verbatim — rewriting it would only leak the gateway's host layout.
 */
export function toHostPaths(value: unknown, runRoot: string): unknown {
  if (typeof value === "string") {
    return value.replace(
      VIRTUAL_PATH_TOKEN,
      (_match, boundary: string, virtualPath: string) => boundary + join(runRoot, virtualPath),
    )
  }
  if (Array.isArray(value)) {
    return value.map(item => toHostPaths(item, runRoot));
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = toHostPaths(item, runRoot);
    }
    return out;
  }
  return value;
}

/**
 * User-local tool dirs the installer puts uv / bun / node into. The gateway may
 * be running under systemd with a minimal PATH, so those dirs are appended when
 * looking a command up — otherwise a tool that is installed looks missing.
 */
export function userLocalToolDirs(home: string = homedir()): string[] {
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA ?? join(home, 'AppData', 'Local');
    return [join(localAppData, 'node'), join(home, '.bun', 'bin'), join(home, '.local', 'bin')];
  }
  return [join(home, '.local', 'bin'), join(home, '.bun', 'bin'), join(home, '.local', 'node', 'bin')];
}

/** process.env.PATH with the user-local tool dirs appended when absent. */
export function mcpSearchPath(currentPath: string = process.env.PATH ?? '', home: string = homedir()): string {
  const sep = process.platform === 'win32' ? ';' : ':';
  const existing = currentPath.split(sep).filter(p => p.length > 0);
  const extra = userLocalToolDirs(home).filter(dir => !existing.includes(dir));
  return [...existing, ...extra].join(sep);
}

/**
 * Deterministic JSON: object keys sorted at every level, `undefined` members
 * dropped. Two spellings of the same config — mcp.json re-saved with its keys in
 * another order, a transport alias (`streamable-http` vs `http`) that the
 * normalizer already folded into `kind` — must never look like a change.
 */
function canonicalJson(value: unknown): string {
  if (value === undefined) return 'null'
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`
}

/**
 * Fingerprint components of one normalized entry. `kind` is already the
 * alias-resolved transport (config.ts maps `streamable-http` and friends to
 * `http`), so key order and alias spelling cannot produce a false "changed".
 */
function fingerprintDescriptor(cfg: NormalizedMcpConfig): Record<string, unknown> {
  if (cfg.kind === 'stdio') {
    return { kind: 'stdio', command: cfg.command, args: cfg.args, env: cfg.env }
  }
  return {
    kind: cfg.kind,
    url: cfg.url.toString(),
    headers: cfg.headers,
    auth: cfg.auth,
  }
}

/**
 * The RESOLVED header (and client_credentials) values of a remote entry, as a
 * canonical string. mcp.json only holds `${VAR}` placeholders, so a token
 * rotated in `<podletDir>/.env` leaves the file byte-identical; this is what
 * makes that rotation count as a change. Never logged or returned: it is only
 * ever fed into the hash below.
 *
 * A value that cannot be resolved (a `${VAR}` with nothing in .env) is recorded
 * as a marker instead of throwing: the connect fails the same way, and the
 * marker differs from any resolved map, so fixing .env still reads as a change.
 */
async function resolvedSecretsDigest(
  name: string,
  cfg: NormalizedMcpConfig,
  secrets: Pick<SecretsManager, 'get'>,
): Promise<string> {
  // A stdio entry hands its env to the child process verbatim: nothing is
  // resolved out of .env on this side, so nothing there can rotate it.
  if (cfg.kind === 'stdio') return ''

  const parts: Record<string, string> = {}

  try {
    const headers = await resolveHeaders(cfg.headers, secrets, name)
    for (const [header, value] of Object.entries(headers)) {
      parts[`header:${header}`] = value
    }
  } catch {
    parts['headers'] = '<unresolved>'
  }

  if (cfg.auth?.method === 'client_credentials') {
    try {
      const resolved = await resolveHeaders(
        { clientId: cfg.auth.clientId, clientSecret: cfg.auth.clientSecret },
        secrets,
        name,
      )
      parts['auth:clientId'] = resolved.clientId
      parts['auth:clientSecret'] = resolved.clientSecret
    } catch {
      parts['auth'] = '<unresolved>'
    }
  }

  return canonicalJson(parts)
}

/**
 * A stable fingerprint of a server's EFFECTIVE config: the normalized entry
 * (keys sorted, transport alias resolved) plus a hash of the resolved
 * header/secret map. Two servers whose fingerprints match are connected to the
 * same thing with the same credentials, so a running instance can be kept;
 * anything else needs a reconnect.
 *
 * Both halves are hashed, so the fingerprint never carries a secret verbatim
 * and is safe to keep on the instance and in a log line.
 */
export async function configFingerprint(
  name: string,
  cfg: NormalizedMcpConfig,
  secrets: Pick<SecretsManager, 'get'>,
): Promise<string> {
  const descriptor = canonicalJson(fingerprintDescriptor(cfg))
  const secretsDigest = createHash('sha256')
    .update(await resolvedSecretsDigest(name, cfg, secrets))
    .digest('hex')
  return createHash('sha256').update(`${descriptor}\n${secretsDigest}`).digest('hex')
}

/** What to tell the user when a tool is missing, in plain language. */
type MissingToolHint = { install: string; url: string }

const MISSING_TOOL_HINTS: Record<string, MissingToolHint> = {
  uvx: { install: 'uv', url: 'https://astral.sh/uv' },
  uv: { install: 'uv', url: 'https://astral.sh/uv' },
  bunx: { install: 'Bun', url: 'https://bun.sh' },
  bun: { install: 'Bun', url: 'https://bun.sh' },
  npx: { install: 'Node.js', url: 'https://nodejs.org' },
  node: { install: 'Node.js', url: 'https://nodejs.org' },
}

/**
 * Finds the executable for an MCP server's `command`. An absolute path is
 * checked on disk; anything else is looked up on PATH (augmented with the
 * user-local tool dirs). Returns the resolved path, or throws a user-facing
 * error naming the missing command and the installer to run.
 */
export function resolveMcpCommand(mcpId: string, command: string): string {
  const isAbsolutePath = command.startsWith('/') || /^[A-Za-z]:[\\/]/.test(command) || command.startsWith('\\\\');
  if (isAbsolutePath) {
    if (existsSync(command)) return command;
  } else {
    const found = Bun.which(command, { PATH: mcpSearchPath() });
    if (found) return found;
  }

  const base = command.split(/[\\/]/).pop() ?? command;
  const hint = MISSING_TOOL_HINTS[base.toLowerCase()];
  const fix = hint
    ? `Install ${hint.install} from ${hint.url} and restart Podlet.`
    : 'Install it and restart Podlet.';
  throw new Error(`MCP server "${mcpId}" needs the "${base}" command, which is not installed. ${fix}`);
}

/**
 * MCP results come back with host paths, because the server resolved them from
 * the absolute paths we sent. The model must never see host paths, so map them
 * back to the virtual roots. Longer prefixes first, the bare run root last, so
 * no absolute run path can survive in the output.
 *
 * STDIO-ONLY: applied only to stdio servers. A remote server never received a
 * host path, so its result text is passed through verbatim; rewriting it could
 * only corrupt output that happens to mention this machine's paths.
 */
export function toVirtualPaths(text: string, runRoot: string): string {
  return text
    .split(join(runRoot, "artifacts")).join("artifacts")
    .split(join(runRoot, "workspace")).join("workspace")
    .split(runRoot).join(".")
}

/** How long a connect (initialize handshake) may take before it is abandoned. */
export const MCP_CONNECT_TIMEOUT_MS = 30_000

/** A connect attempt exceeded MCP_CONNECT_TIMEOUT_MS; its message is already user-facing. */
class ConnectTimeoutError extends Error {}

/**
 * Names what a connect attempt was reaching, the way a user would recognize it:
 * the endpoint host for a remote server, the resolved command's basename for a
 * stdio server.
 */
function endpointDescriptor(mcpId: string, cfg: NormalizedMcpConfig): string {
  if (cfg.kind !== 'stdio') return cfg.url.host
  const fallback = cfg.command.split(/[\\/]/).pop() ?? cfg.command
  try {
    const resolved = resolveMcpCommand(mcpId, cfg.command)
    return resolved.split(/[\\/]/).pop() ?? fallback
  } catch {
    return fallback
  }
}

/**
 * Wraps a connect failure in a user-facing message naming the server and the
 * endpoint it was reaching. The raw error stays reachable as `cause`; the
 * reason is only its message, never a stringified request (no headers).
 * A connect timeout already carries that same shape and is passed through.
 */
function connectFailure(mcpId: string, cfg: NormalizedMcpConfig, err: unknown): Error {
  if (err instanceof ConnectTimeoutError) return err
  const reason = err instanceof Error ? err.message : String(err)
  return new Error(
    `MCP server "${mcpId}" at ${endpointDescriptor(mcpId, cfg)} could not be reached: ${reason}`,
    { cause: err },
  )
}

/**
 * True only when the error says the server's MCP session is gone: a coded 404
 * from Streamable HTTP, or a message reporting a missing/uninitialized/expired
 * session. Auth (401/403), server (5xx), timeouts and plain tool errors are not
 * session loss and must propagate unchanged.
 */
function isSessionLostError(err: unknown): boolean {
  if (err instanceof StreamableHTTPError && err.code === 404) return true
  const message = err instanceof Error ? err.message.toLowerCase() : ''
  if (message === '') return false
  return (
    message.includes('session') &&
    (message.includes('not found') || message.includes('not initialized') || message.includes('expired'))
  )
}

/** Appends only the hints the server explicitly set to `true`; nothing is invented. */
function withHintSuffix(description: string | undefined, annotations: ToolHints | undefined): string | undefined {
  if (!annotations) return description
  const hints = HINT_LABELS
    .filter(([key]) => annotations[key] === true)
    .map(([, label]) => label)
  if (hints.length === 0) return description
  const suffix = `[${hints.join(', ')}]`
  return description ? `${description} ${suffix}` : suffix
}

/** The shape `listTools()` returns; only the tool list is ever used. */
type ListedTools = {
  tools: Array<{
    name: string
    description?: string
    annotations?: ToolHints
    inputSchema: Record<string, unknown>
  }>
}

/**
 * Turns the server's tool list into the gateway's `ChatCompletionTool[]`, the
 * one place the naming rule (`<mcpId>_<toolName>`) and the hint suffix live so
 * the initial listing and a `list_changed` refresh can never drift apart.
 */
function toGatewayTools(mcpId: string, listed: ListedTools['tools']): ChatCompletionTool[] {
  return listed.map((tool) => ({
    type: "function",
    function: {
      name: `${mcpId}_${tool.name}`,
      description: withHintSuffix(tool.description, tool.annotations),
      parameters: tool.inputSchema,
    },
  }));
}

/** The slice of a `Client` the tools-refresh path needs; a fake satisfies it in tests. */
export type ToolListChangedClient = {
  setNotificationHandler(schema: unknown, handler: (notification: unknown) => void | Promise<void>): void
  removeNotificationHandler?(method: string): void
  getServerCapabilities?: () => { tools?: { listChanged?: boolean } } | undefined
  listTools: () => Promise<ListedTools>
}

/** What the refresh handler needs from the manager: the live instance, looked up by id. */
export type ToolListChangedManager = {
  runningInstances: Record<string, { client: unknown; tools: ChatCompletionTool[] }>
}

/**
 * Guards one `list_changed` refresh per server id. Keyed by mcpId, so two
 * servers refresh independently while a burst of notifications from the same
 * server collapses into a single in-flight refresh instead of interleaving two
 * listTools() round trips over the same instance.
 */
const toolListRefreshes = new Map<string, Promise<void>>()

/**
 * Registers the `notifications/tools/list_changed` handler on `client` so a
 * server that changes its tools at runtime is picked up without a restart.
 *
 * A server that does not advertise `tools.listChanged` never sends the
 * notification, so no handler is registered for it. Returns `true` only when a
 * handler was registered — `startserver()` uses that to know it is wired up.
 *
 * The handler re-lists the tools and swaps them onto the live instance inside
 * `manager.runningInstances`, formatted by the same `toGatewayTools` the initial
 * connect uses. It is defensive on purpose: the instance may have been stopped,
 * or replaced by a reconnect, by the time the notification arrives.
 */
export function registerToolListChangedHandler(
  mcpId: string,
  client: ToolListChangedClient,
  manager: ToolListChangedManager,
): boolean {
  if (client.getServerCapabilities?.()?.tools?.listChanged !== true) return false

  client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
    // One refresh at a time per server: a second notification while the first
    // is still listing joins the in-flight refresh rather than racing it.
    const inFlight = toolListRefreshes.get(mcpId)
    if (inFlight) {
      await inFlight
      return
    }
    const refresh = (async () => {
      try {
        // The instance must still be the very client that registered this
        // handler: a stopped server stays stopped, and a reconnected server is
        // reconciled by its own handler, not by this stale one.
        const current = manager.runningInstances[mcpId]
        if (!current || current.client !== client) return

        let listed: ListedTools
        try {
          listed = await client.listTools()
        } catch {
          // A failed re-list keeps the tools we already had; the server is
          // still connected and may announce another change later.
          return
        }

        // Re-check after the await: stop() or a reconnect may have won the race.
        const target = manager.runningInstances[mcpId]
        if (!target || target.client !== client) return
        target.tools = toGatewayTools(mcpId, listed.tools)
      } finally {
        toolListRefreshes.delete(mcpId)
      }
    })()
    toolListRefreshes.set(mcpId, refresh)
    await refresh
  })

  return true
}

export default class MCPManager {
  private filepath: string;
  private podletDir: string;
  mcps: Record<string, MCPConfig> = {};
  configErrors: Record<string, string> = {};
  runningInstances: Record<string, MCPInstance> = {};
  private serialQueue = new SerialQueue();
  private starting: Set<string> = new Set();
  /**
   * The reconcile sweep that is in flight, if any, and whether another pass is
   * owed. A config change landing mid-sweep sets the flag instead of starting a
   * second sweep over the same instances: the running one takes one more pass
   * before it settles, so the change is coalesced and never dropped.
   */
  private reconciling: Promise<void> | null = null;
  private reconcileAgain = false;

  constructor(path: string) {
    this.podletDir = path;
    this.filepath = join(path, 'mcp.json');
  }

  /**
   * Advertised gateway origin, used to build the OAuth redirect URL
   * (`<origin>/mcps/oauth/callback`). The routes set it from the AppConfig; until
   * then the loopback address on the configured port is used.
   */
  private serverConfig?: { publicUrl?: string; port?: number };

  setServerConfig(config?: { publicUrl?: string; port?: number }): void {
    this.serverConfig = config;
  }

  /**
   * The OAuth provider for one server, or `undefined` when the entry is stdio or
   * has no `auth` block. This is the very instance the transport will use, so the
   * route and the connect path can never disagree about the registration.
   */
  async oauthProvider(mcpId: string): Promise<OAuthClientProvider | undefined> {
    const raw = this.mcps[mcpId];
    if (raw === undefined) return undefined;
    const cfg = normalizeMcpConfig(mcpId, raw);
    const secrets = new SecretsManager(this.podletDir);
    return createAuthProvider(mcpId, cfg, secrets, {
      podletDir: this.podletDir,
      server: this.serverConfig,
    });
  }

  /**
   * True when a stored OAuth token exists for this server. The token itself is
   * never read out of the provider here — only whether one exists.
   */
  async isAuthorized(mcpId: string): Promise<boolean> {
    try {
      const raw = this.mcps[mcpId];
      if (raw === undefined) return false;
      const cfg = normalizeMcpConfig(mcpId, raw);
      if (cfg.kind === 'stdio' || cfg.auth?.method !== 'oauth') return false;
      const provider = getOAuthProvider(this.podletDir, mcpId, () =>
        oauthRedirectUrl(this.serverConfig),
      );
      return await provider.hasStoredTokens();
    } catch {
      // A broken entry or an unreadable record is simply "not authorized".
      return false;
    }
  }

  /** Which server a pending OAuth `state` value belongs to, if any. */
  async findOAuthServer(state: string): Promise<string | undefined> {
    return findOAuthServerByState(this.podletDir, state);
  }

  async init() {
    this.configErrors = {};
    const file = Bun.file(this.filepath);
    if (await file.exists()) {
      const allmymcps = await file.json();
      this.mcps = allmymcps.mcpServers ?? {};
      for (const [name, raw] of Object.entries(this.mcps)) {
        try {
          normalizeMcpConfig(name, raw);
        } catch (err) {
          if (err instanceof McpConfigError) {
            this.configErrors[name] = err.message;
          } else {
            throw err;
          }
        }
      }
    } else {
      this.mcps = {};
    }

    // Re-reading the file is exactly when running instances can go stale: an
    // entry may have been edited, invalidated or deleted since the last sweep.
    // Fire-and-forget on purpose — init() runs at boot and from the file
    // watcher, neither of which should wait on a reconnect.
    this.scheduleReconcile();
  }

  /**
   * The fingerprint of one server's CURRENT effective config, or null when the
   * entry is gone (deleted, never configured) or invalid. Both mean "no
   * instance may stay running under that name".
   */
  private async currentFingerprint(mcpId: string): Promise<string | null> {
    const raw = this.mcps[mcpId];
    if (raw === undefined) return null;
    if (this.configErrors[mcpId] !== undefined) return null;
    let cfg: NormalizedMcpConfig;
    try {
      cfg = normalizeMcpConfig(mcpId, raw);
    } catch {
      // Unparsable as well as rejected: the entry cannot be connected to.
      return null;
    }
    return configFingerprint(mcpId, cfg, new SecretsManager(this.podletDir));
  }

  /**
   * Brings the running instances back in line with `this.mcps`.
   *
   * `runningInstances` and `mcps` are two halves of the same fact — what the
   * model may call, and what the user configured — and nothing else keeps them
   * in step. One sweep per running instance:
   *
   * - the entry is no longer configured → stop it, or the model keeps calling
   *   a server nobody configured any more;
   * - the entry is now invalid → stop it;
   * - the fingerprint of the effective config (resolved secrets included)
   *   changed → stop it and connect again on the new config, so `getTools()`
   *   and `call()` reach the new server;
   * - otherwise → leave it alone, a matching config never costs a reconnect.
   *
   * Servers that are configured but not running are left untouched: this
   * reconciles what is running, it does not start what the user never started.
   *
   * Never rejects: the callers do not await it, and one broken server must not
   * abort the sweep for the others.
   */
  reconcileInstances(): Promise<void> {
    if (this.reconciling) {
      // Landed mid-sweep: coalesce. The in-flight run takes one more pass, so
      // the change is applied instead of being overwritten by the sweep that is
      // already walking the instances.
      this.reconcileAgain = true;
      return this.reconciling;
    }
    const run = this.runReconcile();
    this.reconciling = run;
    return run;
  }

  private async runReconcile(): Promise<void> {
    try {
      do {
        this.reconcileAgain = false;
        await this.sweepInstances();
      } while (this.reconcileAgain);
    } catch (err) {
      // Nothing awaits this in production, so a rejection here would surface as
      // an unhandled one. Log it and let the manager keep working.
      console.error('[MCP] Reconcile failed:', err);
    } finally {
      this.reconciling = null;
    }
  }

  private async sweepInstances(): Promise<void> {
    // Snapshot the names: stopping and reconnecting must not reshuffle a loop
    // that is already walking the record.
    for (const mcpId of Object.keys(this.runningInstances)) {
      try {
        const instance = this.runningInstances[mcpId];
        // Stopped by a concurrent stop()/stopAll() while we walked past it.
        if (!instance) continue;

        if (this.mcps[mcpId] === undefined) {
          await this.stop(mcpId);
          continue;
        }
        if (this.configErrors[mcpId] !== undefined) {
          await this.stop(mcpId);
          continue;
        }

        const current = await this.currentFingerprint(mcpId);
        if (current === null) {
          await this.stop(mcpId);
          continue;
        }
        if (instance.fingerprint === current) continue;

        // The endpoint, a header or a resolved secret changed: drop the old
        // connection and connect again, so the tool schema and every call come
        // from the server as it is configured now.
        await this.stop(mcpId);
        await this.startserver(mcpId);
      } catch (err) {
        // Per-server: a server that fails to reconnect must never block the
        // rest of the sweep.
        console.error(`[MCP] Failed to reconcile "${mcpId}":`, err);
      }
    }
  }

  /**
   * Fire-and-forget reconcile for the config-mutating entry points. They return
   * before the reconnection finishes on purpose (the API writes the file and
   * answers), so a rejection here is logged rather than left unhandled.
   */
  private scheduleReconcile(): void {
    void this.reconcileInstances().catch((err) => {
      console.error('[MCP] Reconcile failed:', err);
    });
  }

  async startserver(mcpId: string) {
    // Pressing Start on a server that is already running used to be a silent
    // no-op that reported success, whatever had changed in the meantime. It is
    // only a no-op while the instance is connected on the config that is
    // current; anything else (a new url, a new header, a rotated secret) is
    // applied by replacing the connection instead.
    const existing = this.runningInstances[mcpId];
    if (existing) {
      const current = await this.currentFingerprint(mcpId);
      if (current !== null && existing.fingerprint === current) return;
      await this.stop(mcpId);
    }

    while (this.starting.has(mcpId)) {
      await new Promise(r => setTimeout(r, 100));
    }
    if (this.runningInstances[mcpId]) return;

    this.starting.add(mcpId);
    let reconcileAfterStart = false;
    try {
      const raw = this.mcps[mcpId]
      if (raw === undefined) {
        throw new Error(`MCP server "${mcpId}" is not configured`)
      }
      const config = normalizeMcpConfig(mcpId, raw)
      const secrets = new SecretsManager(this.podletDir)
      // Captured from the very config this connect uses, so the stored
      // fingerprint describes the live connection rather than the file.
      const fingerprint = await configFingerprint(mcpId, config, secrets)

      // A transport cannot be restarted, so a retry must use a fresh Client.
      // The connect is bounded by MCP_CONNECT_TIMEOUT_MS: the SDK's
      // `Client.connect` takes a RequestOptions signal, and its request path
      // aborts on it — but a transport whose start() never resolves (an SSE
      // stream waiting for its endpoint event, a black-holed HTTP socket) never
      // reaches that request, so the handshake is ALSO raced against a timer
      // that aborts the signal and closes the transport. On any failure the
      // created transport is closed before the error propagates, so a failed
      // probe leaves nothing open behind it.
      const connectWith = async (cfg: NormalizedMcpConfig) => {
        const { transport, kind, url } = await createMcpTransport(mcpId, cfg, secrets, resolveMcpCommand, {
          podletDir: this.podletDir,
          server: this.serverConfig,
        })
        const client = new Client(
          { name: "mcp-gateway", version: "1.0.0" },
          { capabilities: {} }
        )
        const controller = new AbortController()
        let timer: ReturnType<typeof setTimeout> | undefined
        const timeout = new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            controller.abort()
            reject(
              new ConnectTimeoutError(
                `MCP server "${mcpId}" at ${endpointDescriptor(mcpId, cfg)} did not answer within ${MCP_CONNECT_TIMEOUT_MS / 1000}s`,
              ),
            )
          }, MCP_CONNECT_TIMEOUT_MS)
        })
        const connecting = client.connect(transport, { signal: controller.signal })
        // The race observes this promise; the no-op handler only keeps a late
        // rejection from surfacing as unhandled when the timer wins.
        connecting.catch(() => {})
        try {
          await Promise.race([connecting, timeout])
        } catch (err) {
          try {
            await transport.close()
          } catch {
            // The transport is already broken; the connect error is what matters.
          }
          throw err
        } finally {
          clearTimeout(timer)
        }
        return { client, kind, url }
      }

      let connected: Awaited<ReturnType<typeof connectWith>>
      try {
        connected = await connectWith(config)
      } catch (err) {
        // A 401 from an OAuth-protected server means "the user must authorize",
        // not "this server is broken". The SDK raises UnauthorizedError for it and
        // the caller has to tell the two apart, so it is rethrown as-is, BEFORE
        // the generic wrapping below. It is also not a wrong-transport signal (it
        // is no StreamableHTTPError/SseError), so no fallback probe runs.
        if (err instanceof UnauthorizedError) throw err
        if (MCP_TRANSPORT_FALLBACK && config.kind !== 'stdio' && isWrongTransportError(err)) {
          const alternateKind: 'http' | 'sse' = config.kind === 'http' ? 'sse' : 'http'
          const alternate: NormalizedMcpConfig = { ...config, kind: alternateKind }
          try {
            connected = await connectWith(alternate)
          } catch (altErr) {
            throw connectFailure(mcpId, alternate, altErr)
          }
        } else {
          throw connectFailure(mcpId, config, err)
        }
      }

      const { client, kind, url } = connected
      const instructions = client.getInstructions()?.trim() || undefined

      let toolsResult: Awaited<ReturnType<typeof client.listTools>>
      try {
        toolsResult = await client.listTools()
      } catch (err) {
        // Not a connect failure, but the same rule applies: nothing is stored
        // in runningInstances, so the transport must not be left open either.
        try {
          await client.close()
        } catch {
          // Ignore; the listTools error is the one to report.
        }
        throw err
      }

      const tools: ChatCompletionTool[] = toGatewayTools(mcpId, toolsResult.tools);

      // Resources and prompts are optional surfaces, discovered only for the
      // capabilities the server advertised. Unlike `listTools` above, a failure
      // here never fails the start: the affected slice stays empty and the
      // server keeps its tools. The same path serves stdio and remote servers.
      const { resources, resourceTemplates, prompts } = await fetchResourcesAndPrompts(client);

      // The handshake can take seconds, and the entry may have been edited or
      // deleted while it ran (an mcp.json save, a delete from the settings
      // page). Registering blindly would resurrect a removed server, or keep a
      // connection the next sweep would have no reason to look at, so re-read
      // the entry now — the same check the sweep makes, applied to the value
      // that resolved while we were busy.
      const liveFingerprint = await this.currentFingerprint(mcpId);
      if (liveFingerprint === null) {
        try {
          await client.close();
        } catch {
          // The connection is being discarded either way.
        }
        throw new Error(
          this.mcps[mcpId] === undefined
            ? `MCP server "${mcpId}" is not configured`
            : `MCP server "${mcpId}" has an invalid configuration: ` +
              (this.configErrors[mcpId] ?? 'the entry changed while it was starting'),
        );
      }

      this.runningInstances[mcpId] = {
        client,
        tools,
        instructions,
        kind,
        url,
        resources,
        resourceTemplates,
        prompts,
        // The config this connection actually used, not the one on disk now.
        fingerprint,
      };

      // The server can change its tool list at runtime (a remote server after
      // more scopes are granted, a stdio server after loading a plugin), which
      // it announces with `notifications/tools/list_changed`. Handler only when
      // the server advertises the capability it would notify with; otherwise
      // nothing is left registered for a notification that can never arrive.
      registerToolListChangedHandler(mcpId, client, this);

      // The entry moved on while we were connecting: the instance is stored
      // under the fingerprint it connected with, so one more sweep sees the
      // difference and reconnects it on whatever is current now.
      reconcileAfterStart = liveFingerprint !== fingerprint;
    } finally {
      this.starting.delete(mcpId);
    }

    // Deferred until after the `finally` above: the sweep reads `starting` as
    // "a connect is in flight" and must not meet this very start.
    if (reconcileAfterStart) this.scheduleReconcile();
  }

  /** The running instance for `mcpId`, or a readable error naming the id. */
  private requireInstance(mcpId: string): MCPInstance {
    const instance = this.runningInstances[mcpId];
    if (!instance) {
      throw new Error(`MCP server "${mcpId}" is not running`);
    }
    return instance;
  }

  /**
   * Reads one resource from a running server and returns its contents.
   *
   * The URI reaches the server VERBATIM: a remote server never received a host
   * path from us, so there is nothing to translate, and a stdio server speaks
   * the same URI scheme it listed — rewriting either would only corrupt it.
   */
  async readResource(mcpId: string, uri: string) {
    const instance = this.requireInstance(mcpId);
    const result = await instance.client.readResource({ uri });
    return result.contents;
  }

  /**
   * Instantiates a prompt on a running server and returns its messages. Like
   * `readResource`, the name and arguments pass through verbatim; absent
   * `args` sends no `arguments` field at all.
   */
  async getPrompt(mcpId: string, name: string, args?: Record<string, string>) {
    const instance = this.requireInstance(mcpId);
    const result = await instance.client.getPrompt(
      args === undefined ? { name } : { name, arguments: args },
    );
    return result.messages;
  }

  async create(mcpsIds: string[]) {
    const servertostart = []
    for (const mcpId of mcpsIds) {
      servertostart.push(this.startserver(mcpId))
    }
    await Promise.all(servertostart)
  }

  async call(
    toolname: string,
    toolCallId: string,
    args: Record<string, unknown>,
    signal: AbortSignal | undefined,
    runRoot: string,
  ): Promise<LiteLLMMessage> {
    let mcpId: string | null = null;
    let actualToolName: string | null = null;
    for (const [id, instance] of Object.entries(this.runningInstances)) {
      const found = instance.tools.find(
        (t): t is Extract<ChatCompletionTool, { type: 'function' }> =>
          t.type === 'function' && t.function.name === toolname,
      );
      if (found) {
        mcpId = id;
        actualToolName = found.function.name.slice(id.length + 1);
        break;
      }
    }
    if (!mcpId || actualToolName === null) {
      throw new Error(`No running MCP instance found for tool: ${toolname}`);
    }
    const instance = this.runningInstances[mcpId]
    // Path translation is stdio-only: only a child process on this machine can
    // act on host paths, and only its results can carry them back.
    const isStdio = instance.kind === 'stdio'
    const callArgs = isStdio ? (toHostPaths(args, runRoot) as Record<string, unknown>) : args

    // The signal rides on the SDK's per-request options, so a user Stop cancels
    // the in-flight MCP request rather than abandoning it mid-call.
    const callTool = (current: MCPInstance) =>
      current.client.callTool({ name: actualToolName, arguments: callArgs }, undefined, { signal })

    let result: Awaited<ReturnType<typeof callTool>>
    try {
      result = await callTool(instance)
    } catch (err) {
      if (!isSessionLostError(err)) throw err
      // The remote session died mid-run. Drop the dead instance, reconnect once
      // and retry this tool call once; a second failure is thrown as-is.
      await this.stop(mcpId)
      await this.startserver(mcpId)
      const reconnected = this.runningInstances[mcpId]
      if (!reconnected) {
        throw new Error(`No running MCP instance found for tool: ${toolname}`)
      }
      result = await callTool(reconnected)
    }

    const serialized = JSON.stringify(result.content)
    return {
      role: "tool",
      tool_call_id: toolCallId,
      content: isStdio ? toVirtualPaths(serialized, runRoot) : serialized,
    }
  }

  async stop(mcpid: string) {
    const instance = this.runningInstances[mcpid];
    if (!instance) return;

    try {
      const transport = instance.client.transport;
      if (transport instanceof StreamableHTTPClientTransport) {
        try {
          await transport.terminateSession();
        } catch {
          // A server may answer 405 to DELETE; the session is gone either way.
        }
      }
      await instance.client.close();
    } finally {
      delete this.runningInstances[mcpid];
    }
  }

  async stopAll() {
    const instances = Object.values(this.runningInstances);
    this.runningInstances = {};
    await Promise.all(
      instances.map(async (instance) => {
        try {
          const transport = instance.client.transport;
          if (transport instanceof StreamableHTTPClientTransport) {
            try {
              await transport.terminateSession();
            } catch {
              // A server may answer 405 to DELETE; the session is gone either way.
            }
          }
          await instance.client.close();
        } catch {
          // stopAll must always resolve.
        }
      })
    );
  }

  getTools(mcpids: string[]): ChatCompletionTool[] {
    const tools: ChatCompletionTool[] = []
    for (const mcpid of mcpids) {
      const instance = this.runningInstances[mcpid]
      if (!instance) continue
      tools.push(...instance.tools)
    }
    return tools
  }

  getInstructions(mcpIds: string[]): Array<{ id: string; instructions: string }> {
    const seen = new Set<string>()
    const result: Array<{ id: string; instructions: string }> = []
    for (const mcpId of mcpIds) {
      if (seen.has(mcpId)) continue
      seen.add(mcpId)
      const instance = this.runningInstances[mcpId]
      if (!instance) continue
      const instructions = instance.instructions?.trim()
      if (!instructions) continue
      result.push({ id: mcpId, instructions })
    }
    return result
  }

  isRunning(toolName: string): boolean {
    for (const instance of Object.values(this.runningInstances)) {
      if (instance.tools.some(t => t.type === 'function' && t.function.name === toolName)) {
        return true;
      }
    }
    return false;
  }

  async createConfig(name: string, config: MCPConfig): Promise<MCPConfig> {
    return this.serialQueue.enqueue(async () => {
      if (this.mcps[name]) {
        throw new Error('MCP already exists: ' + name);
      }
      normalizeMcpConfig(name, config);
      this.mcps[name] = config;
      await this.save();
      return config;
    });
  }

  async updateConfig(name: string, partial: Partial<MCPConfig>): Promise<MCPConfig> {
    return this.serialQueue.enqueue(async () => {
      if (!this.mcps[name]) {
        throw new Error('MCP not found: ' + name);
      }
      const current = this.mcps[name];
      // Merging a Partial over a union member cannot be typed here; the result is
      // validated at runtime below.
      const candidate = { ...current, ...partial } as unknown as MCPConfig;
      let next: MCPConfig;
      try {
        normalizeMcpConfig(name, candidate);
        next = candidate;
      } catch (err) {
        // A patch that switches config family (a stdio entry plus {url}) merges
        // into an entry carrying both `command` and `url`, which is invalid. If
        // the patch alone is a complete valid entry, it replaces the whole one.
        try {
          normalizeMcpConfig(name, partial);
          next = partial as unknown as MCPConfig;
        } catch {
          throw err;
        }
      }
      this.mcps[name] = next;
      await this.save();
      // A running instance is still on the old config: sweep it onto the new
      // one (or stop it when the new entry turned out invalid). Deliberately
      // not awaited — the caller is answered once the file is written.
      this.scheduleReconcile();
      return this.mcps[name];
    });
  }

  async deleteConfig(name: string): Promise<void> {
    return this.serialQueue.enqueue(async () => {
      if (!this.mcps[name]) {
        throw new Error('MCP not found: ' + name);
      }
      await this.stop(name);
      delete this.mcps[name];
      await this.save();
      // Sweep after the delete: a connect that was in flight when the entry
      // vanished must not leave an orphan behind.
      this.scheduleReconcile();
    });
  }

  private async save(): Promise<void> {
    await Bun.file(this.filepath).write(JSON.stringify({ mcpServers: this.mcps }, null, 2));
  }
}
