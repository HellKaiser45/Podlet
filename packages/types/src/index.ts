export type {
  ChatCompletionTool,
  ChatCompletionChunk,
  ChatCompletionMessageToolCall,
  ChatCompletionMessageParam,
  ChatCompletionAssistantMessageParam,
  ChatCompletionUserMessageParam,
  ChatCompletionContentPart,
} from 'openai/resources/chat/completions'

import type { ChatCompletionContentPart } from 'openai/resources/chat/completions'

/**
 * A content part the gateway may send to litellm. OpenAI's union has no
 * `video_url` member, but litellm's Gemini path accepts one, so the union is
 * widened here once instead of being cast at every call site.
 */
export type PodletContentPart =
  | ChatCompletionContentPart
  | { type: 'video_url'; video_url: { url: string } }

/**
 * Env var litellm reads for a provider: "openrouter" -> "OPENROUTER_API_KEY".
 * Trimmed, uppercased, every char outside A-Z0-9 replaced with `_`, then
 * `_API_KEY` appended.
 */
export function keyNameForProvider(provider: string): string {
  return provider.trim().toUpperCase().replace(/[^A-Z0-9]/g, '_') + '_API_KEY'
}

//==============================
// CONFIG
// =============================

export interface ConfigFile {
  server?: {
    port?: number;
    host?: string;
    pythonPort?: number;
    webPort?: number;
    /** Advertised public base URL, e.g. `http://podlet.local:3000`. Overrides the advertised host. */
    publicUrl?: string;
    /** Also serve TLS on port + 1 with a self-signed cert (phone mic needs a secure context). Defaults to true. */
    https?: boolean;
  };
  database?: {
    path?: string;
  };
  features?: {
    approvals?: ApprovalMode | string;
  };
}

/**
 * One image returned by `see_image`. Defined once here so the tool that
 * produces the receipt and the hydration pass that consumes it agree on the
 * shape without duplicating it.
 */
export interface SeeImageReceipt {
  vpath: string;
  id: string;
  sha: string;
  source: {
    mime: string;
    width: number;
    height: number;
    bytes: number;
    mtime_ms: number; // source file mtime in ms at view time
  };
  rendered: {
    mime: string;
    width: number;
    height: number;
    bytes: number;
    format: 'png' | 'jpeg';
  };
  tokens_est: number;
  dropped_from_context: boolean;
}

export interface AppConfig {
  podletDir: string;
  dbName: string;
  llmApiUrl: string;
  port: number;
  host: string;
  pythonPort: number;
  webPort: number;
  dbPath: string;
  corsOrigin: string;
  approvals: ApprovalMode;
  publicUrl?: string;
  /** TLS listener on port + 1 with a self-signed cert. Defaults to true. */
  https?: boolean;
}

//==============================
// MCP
//==============================

/** Transport an MCP server is reached over. */
export type McpTransportKind = 'stdio' | 'http' | 'sse'

export interface StdioMcpConfig {
  type?: 'stdio'
  command: string
  args?: string[]
  env?: Record<string, string>
}

export interface HttpMcpConfig {
  /** 'sse' = legacy HTTP+SSE transport (the default when only `url` is given);
   *  'http' = Streamable HTTP, which must be written explicitly. */
  type?: 'http' | 'sse'
  url: string
  headers?: Record<string, string>
  /**
   * How this remote server is authenticated. Absent means "no auth": the
   * transport sends whatever `headers` resolved to and nothing else.
   *
   * - `{ method: 'oauth' }` — interactive OAuth 2.1 authorization-code + PKCE.
   *   The gateway registers itself with the server's authorization server and
   *   the user approves access in a browser; the resulting tokens live in
   *   `<podletDir>/mcp-auth/<name>.json`, never in `mcp.json`.
   * - `{ method: 'client_credentials'; clientId; clientSecret }` —
   *   machine-to-machine. Both fields may be `${VAR}` placeholders resolved
   *   from `<podletDir>/.env` at connect time; the file keeps the placeholder.
   */
  auth?:
    | { method: 'oauth' }
    | { method: 'client_credentials'; clientId: string; clientSecret: string }
}

/**
 * One MCP server entry, as stored in `mcp.json`.
 *
 * `type` is optional: `command` implies stdio, a bare `url` means `sse`, and an
 * entry that carries both a `command` and a `url` is invalid (validated at
 * runtime elsewhere, not by these types). `auth` exists on the remote (url)
 * member only; a stdio entry is a child process on this machine and carries
 * its credentials in `env` instead.
 */
export type McpServerConfig = StdioMcpConfig | HttpMcpConfig

//==============================
// CLI CONTRACT
//==============================

/** Lifecycle state of one run. */
export type RunState = 'working' | 'blocked' | 'done' | 'failed' | 'stopped';

/** What a blocked run is waiting on. */
export type WaitingFor = 'permission' | 'input';

/** Surface that started a run. */
export type RunSource = 'ui' | 'cli' | 'api';

/** How approvals are decided for a run. */
export type ApprovalMode = 'ask' | 'auto-all' | 'deny-all';

/** Mirrors Claude Code's result subtype vocabulary. */
export type CliResultSubtype =
  | 'success'
  | 'error_max_turns'
  | 'error_during_execution'
  | 'error_cancelled'
  | 'error_timeout'
  | 'error_denied';

export interface CliUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  costUsd?: number;
}

/**
 * Terminal result record. Mirrors Claude Code's result message semantics:
 * `subtype: 'success'` may still carry `isError: true` when the run completed
 * but ended in an error condition.
 */
export interface CliResultRecord {
  subtype: CliResultSubtype;
  isError: boolean;
  result: string | null;
  stopReason: string | null;
  numTurns: number;
  usage: CliUsage;
}

/** Discriminated union of run status. */
export type RunStatus =
  | { state: 'working' }
  | { state: 'blocked'; waitingFor: WaitingFor }
  | { state: 'done'; result?: CliResultRecord }
  | { state: 'failed'; error?: string; result?: CliResultRecord }
  | { state: 'stopped'; result?: CliResultRecord };

interface CliEventBase {
  runId: string;
  /** Monotonic per-run sequence number. */
  seq: number;
}

/** Machine-readable NDJSON event contract for the CLI. */
export type CliEvent =
  | (CliEventBase & { type: 'run_started'; agentId: string; sessionId?: string })
  | (CliEventBase & { type: 'message_delta'; messageId?: string; delta: string })
  | (CliEventBase & { type: 'tool_started'; toolCallId: string; toolName: string; args?: string })
  | (CliEventBase & { type: 'tool_finished'; toolCallId: string; toolName?: string; content: string; isError?: boolean })
  | (CliEventBase & { type: 'approval_requested'; toolCallId: string; toolName?: string; description?: string })
  | (CliEventBase & { type: 'approval_resolved'; toolCallId: string; decision: 'approved' | 'denied' | 'rejected'; source?: 'ui' | 'policy' })
  | (CliEventBase & { type: 'run_finished'; status: RunStatus; result?: CliResultRecord })
  | (CliEventBase & { type: 'error'; message: string; code?: string });
