import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { SSEClientTransport, SseError } from '@modelcontextprotocol/sdk/client/sse.js'
import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js'
import { ClientCredentialsProvider } from '@modelcontextprotocol/sdk/client/auth-extensions.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { McpTransportKind } from '@podlet/types'
import type { SecretsManager } from '../../system/secrets'
import type { NormalizedMcpConfig } from './config'
import { resolveHeaders } from './headers'
import { getOAuthProvider, oauthRedirectUrl } from './oauth'

/**
 * Gates the symmetric http/sse transport probe in `startserver`. Leaving this
 * `true` lets a server configured with the wrong remote transport kind (the
 * default for a bare `url` is `sse`) still connect; flip to `false` to revert
 * to a single attempt with the configured kind.
 */
export const MCP_TRANSPORT_FALLBACK = true

/** HTTP statuses that mean "this endpoint is not the transport you used". */
const WRONG_TRANSPORT_STATUS_CODES = new Set([400, 404, 405])

/**
 * True only when the error is an SDK transport error carrying a 400, 404 or 405
 * status. Auth failures (401/403), server errors (5xx), connection/DNS/TLS
 * errors and timeouts are never a wrong-transport signal, so they never trigger
 * a second request. An SDK `UnauthorizedError` is not a `StreamableHTTPError`
 * or an `SseError` at all, so an OAuth-protected server is never re-probed on
 * the other transport kind.
 */
export function isWrongTransportError(err: unknown): boolean {
  if (err instanceof StreamableHTTPError || err instanceof SseError) {
    return err.code !== undefined && WRONG_TRANSPORT_STATUS_CODES.has(err.code)
  }
  return false
}

/**
 * What the OAuth providers need that the transport factory cannot know by
 * itself: where the per-server auth records live and which origin the gateway
 * advertises (that origin plus `/mcps/oauth/callback` is the redirect URL).
 */
export type McpOAuthOptions = {
  podletDir: string
  server?: { publicUrl?: string; port?: number }
}

export type McpTransportResult = {
  transport: Transport
  kind: McpTransportKind
  /** String form of the endpoint; present only for remote kinds. */
  url?: string
}

/**
 * Builds the OAuth client provider for a remote entry, or `undefined` when the
 * entry has no `auth` block (or is stdio, which carries its credentials in
 * `env` instead).
 *
 * The provider is handed to the SDK transport, which drives it through
 * `@modelcontextprotocol/sdk/client/auth.js`: a 401 makes the transport run the
 * authorization (or refresh) flow, and a flow that cannot finish surfaces as an
 * SDK `UnauthorizedError`.
 */
export async function createAuthProvider(
  mcpId: string,
  cfg: NormalizedMcpConfig,
  secrets: Pick<SecretsManager, 'get'>,
  oauth?: McpOAuthOptions,
): Promise<OAuthClientProvider | undefined> {
  if (cfg.kind === 'stdio' || !cfg.auth) return undefined

  if (cfg.auth.method === 'oauth') {
    if (!oauth) {
      throw new Error(
        `MCP server "${mcpId}" uses OAuth, but the gateway has no directory to keep the authorization in.`,
      )
    }
    // One instance per server name; the record on disk is the real state, so a
    // restart resumes the same registration and tokens. The redirect URL is a
    // getter so a provider created before the advertised origin was known still
    // registers the current one.
    return getOAuthProvider(oauth.podletDir, mcpId, () => oauthRedirectUrl(oauth.server))
  }

  // client_credentials: both fields may be `${VAR}` placeholders. They go
  // through the same resolver the headers use (headers.ts) rather than a second
  // `${VAR}` parser — that also rejects a value containing a line break and
  // never echoes a resolved value in an error.
  const resolved = await resolveHeaders(
    { clientId: cfg.auth.clientId, clientSecret: cfg.auth.clientSecret },
    secrets,
    mcpId,
  )
  return new ClientCredentialsProvider({
    clientId: resolved.clientId,
    clientSecret: resolved.clientSecret,
    clientName: 'Podlet',
  })
}

/**
 * Builds the client transport for a normalized MCP config. Stdio command
 * resolution is injected (it lives in client.ts) so this module does not import
 * client.ts and the two cannot form an import cycle.
 */
export async function createMcpTransport(
  mcpId: string,
  cfg: NormalizedMcpConfig,
  secrets: Pick<SecretsManager, 'get'>,
  resolveCommand: (mcpId: string, command: string) => string,
  oauth?: McpOAuthOptions,
): Promise<McpTransportResult> {
  if (cfg.kind === 'stdio') {
    const transport = new StdioClientTransport({
      command: resolveCommand(mcpId, cfg.command),
      args: cfg.args,
      env: cfg.env,
    })
    return { transport, kind: 'stdio' }
  }

  const headers = await resolveHeaders(cfg.headers, secrets, mcpId)
  const authProvider = await createAuthProvider(mcpId, cfg, secrets, oauth)

  if (cfg.kind === 'http') {
    const transport = new StreamableHTTPClientTransport(cfg.url, {
      requestInit: { headers },
      authProvider,
    })
    return { transport, kind: 'http', url: cfg.url.toString() }
  }

  // `requestInit` covers only the recurring POSTs; the long-lived GET stream is
  // opened by the `eventsource` package and takes its headers from
  // `eventSourceInit.fetch`. Attach the resolved headers on BOTH the stream and
  // every POST, or the server 401s on the stream. The SDK passes `init.headers`
  // as a `Headers` instance (with Accept: text/event-stream and
  // mcp-protocol-version), so merge into it instead of object-spreading; the
  // configured headers win on a same-named collision.
  const sseFetch = (input: string | URL, init?: RequestInit): Promise<Response> => {
    const merged = new Headers(init?.headers)
    for (const [name, value] of Object.entries(headers)) merged.set(name, value)
    return fetch(input, { ...init, headers: merged })
  }

  const transport = new SSEClientTransport(cfg.url, {
    requestInit: { headers },
    eventSourceInit: { fetch: sseFetch },
    authProvider,
  })
  return { transport, kind: 'sse', url: cfg.url.toString() }
}
