/**
 * Runtime validation for one `mcpServers` entry in `mcp.json`. The types in
 * `@podlet/types` are compile-time only and the file is user-edited JSON, so
 * every rule is enforced here. Messages are returned to the client as-is and
 * therefore never echo a header or env value — only the server name and the
 * offending key.
 */

export class McpConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'McpConfigError';
  }
}

export type NormalizedMcpConfig =
  | { kind: 'stdio'; command: string; args: string[]; env: Record<string, string> }
  | { kind: 'http' | 'sse'; url: URL; headers: Record<string, string>; auth?: McpAuthConfig };

/**
 * How a remote entry authenticates. `clientId`/`clientSecret` are kept exactly
 * as written (`${VAR}` placeholders included): resolution happens at connect
 * time, so mcp.json never holds the secret itself.
 */
export type McpAuthConfig =
  | { method: 'oauth' }
  | { method: 'client_credentials'; clientId: string; clientSecret: string };

/** RFC 7230 token: the characters an HTTP header field name may contain. */
const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

const STDIO_KEYS = ['command', 'args', 'env', 'type'] as const;
const REMOTE_KEYS = ['url', 'headers', 'type', 'auth'] as const;

/** The keys `auth` may carry, per method. */
const AUTH_KEYS_OAUTH = ['method'] as const;
const AUTH_KEYS_CLIENT_CREDENTIALS = ['method', 'clientId', 'clientSecret'] as const;

const HTTP_ALIASES = new Set(['http', 'streamable-http', 'streamablehttp', 'streamable_http']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Validates a `Record<string, string>` map (env or headers), naming only keys. */
function readStringMap(
  name: string,
  key: 'env' | 'headers',
  value: unknown,
  isHeader: boolean,
): Record<string, string> {
  if (!isPlainObject(value)) {
    throw new McpConfigError(
      `MCP server "${name}" has "${key}": expected an object mapping names to string values.`,
    );
  }

  const out: Record<string, string> = {};
  for (const [entryKey, entryValue] of Object.entries(value)) {
    if (isHeader) {
      if (/[\r\n]/.test(entryKey)) {
        throw new McpConfigError(
          `MCP server "${name}" has "headers": a header name contains a line break, which is not allowed.`,
        );
      }
      if (!HEADER_NAME_PATTERN.test(entryKey)) {
        throw new McpConfigError(
          `MCP server "${name}" has "headers": "${entryKey}" is not a valid HTTP header name.`,
        );
      }
    }

    if (typeof entryValue !== 'string') {
      throw new McpConfigError(
        `MCP server "${name}" has "${key}": value for "${entryKey}" must be a string.`,
      );
    }

    if (isHeader && /[\r\n]/.test(entryValue)) {
      throw new McpConfigError(
        `MCP server "${name}" has "headers": value for "${entryKey}" contains a line break, which is not allowed.`,
      );
    }

    out[entryKey] = entryValue;
  }

  return out;
}

/**
 * Validates the `auth` block of a remote entry. The two methods are disjoint:
 * an `oauth` block carries nothing but `method`, a `client_credentials` block
 * additionally requires both non-empty strings. An unknown key is a config
 * error here exactly as it is at the top level, and a value is never echoed —
 * only the server name and the key name.
 */
function readAuth(name: string, value: unknown): McpAuthConfig {
  if (!isPlainObject(value)) {
    throw new McpConfigError(
      `MCP server "${name}" has "auth": expected an object with a "method".`,
    );
  }

  const method = value.method;
  if (method !== 'oauth' && method !== 'client_credentials') {
    throw new McpConfigError(
      `MCP server "${name}" has "auth": "method" must be "oauth" or "client_credentials", ` +
        `not ${JSON.stringify(method) ?? 'undefined'}.`,
    );
  }

  const allowed: readonly string[] =
    method === 'oauth' ? AUTH_KEYS_OAUTH : AUTH_KEYS_CLIENT_CREDENTIALS;

  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new McpConfigError(
        `MCP server "${name}" has an unknown key "auth.${key}". Allowed keys for method ` +
          `"${method}": ${allowed.map((k) => `auth.${k}`).join(', ')}.`,
      );
    }
  }

  if (method === 'oauth') {
    // Nothing else belongs here: a stray clientId/clientSecret is a key error
    // above, so an `oauth` entry can never carry an unused secret.
    return { method: 'oauth' };
  }

  if (typeof value.clientId !== 'string' || value.clientId.trim() === '') {
    throw new McpConfigError(
      `MCP server "${name}" has "auth": method "client_credentials" needs a non-empty string "clientId".`,
    );
  }
  if (typeof value.clientSecret !== 'string' || value.clientSecret.trim() === '') {
    throw new McpConfigError(
      `MCP server "${name}" has "auth": method "client_credentials" needs a non-empty string "clientSecret".`,
    );
  }

  return { method: 'client_credentials', clientId: value.clientId, clientSecret: value.clientSecret };
}

/** Resolves the `type` field to a transport keyword, or throws listing the valid values. */
function resolveType(name: string, rawType: unknown): 'stdio' | 'http' | 'sse' {
  if (rawType === undefined) {
    throw new McpConfigError('unreachable');
  }
  const normalized = typeof rawType === 'string' ? rawType.trim().toLowerCase() : null;
  if (normalized === 'stdio') return 'stdio';
  if (normalized === 'sse') return 'sse';
  if (normalized !== null && HTTP_ALIASES.has(normalized)) return 'http';
  throw new McpConfigError(
    `MCP server "${name}" has "type": ${JSON.stringify(rawType)}, which is not a recognized transport. ` +
      'Use "stdio", "http" or "sse" (aliases for http: streamable-http, streamableHttp, streamable_http).',
  );
}

export function normalizeMcpConfig(name: string, raw: unknown): NormalizedMcpConfig {
  if (!isPlainObject(raw)) {
    throw new McpConfigError(`MCP server "${name}" must be a JSON object.`);
  }

  const hasCommand = 'command' in raw;
  const hasUrl = 'url' in raw;

  if (hasCommand && hasUrl) {
    throw new McpConfigError(
      `MCP server "${name}" cannot have both "command" and "url". Remove one of them.`,
    );
  }
  if (!hasCommand && !hasUrl) {
    throw new McpConfigError(
      `MCP server "${name}" must have either "command" (stdio) or "url" (http/sse).`,
    );
  }

  const allowedKeys: readonly string[] = hasCommand ? STDIO_KEYS : REMOTE_KEYS;
  for (const key of Object.keys(raw)) {
    if (!allowedKeys.includes(key)) {
      throw new McpConfigError(
        `MCP server "${name}" has an unknown key "${key}". Allowed keys: ${allowedKeys.join(', ')}.`,
      );
    }
  }

  if (hasCommand) {
    if ('type' in raw && raw.type !== undefined) {
      const resolved = resolveType(name, raw.type);
      if (resolved !== 'stdio') {
        throw new McpConfigError(
          `MCP server "${name}" has "command", so its type must be stdio, not ${JSON.stringify(raw.type)}. ` +
            'Remove "type" or set it to "stdio".',
        );
      }
    }

    if (typeof raw.command !== 'string' || raw.command.trim() === '') {
      throw new McpConfigError(`MCP server "${name}" has "command": expected a non-empty string.`);
    }

    let args: string[] = [];
    if (raw.args !== undefined) {
      if (!Array.isArray(raw.args) || !raw.args.every(a => typeof a === 'string')) {
        throw new McpConfigError(`MCP server "${name}" has "args": expected an array of strings.`);
      }
      args = [...(raw.args as string[])];
    }

    const env = raw.env === undefined ? {} : readStringMap(name, 'env', raw.env, false);

    return { kind: 'stdio', command: raw.command, args, env };
  }

  // Remote entry (url present, command absent).
  let resolvedType: 'http' | 'sse' = 'sse';
  if ('type' in raw && raw.type !== undefined) {
    const resolved = resolveType(name, raw.type);
    if (resolved === 'stdio') {
      throw new McpConfigError(
        `MCP server "${name}" has "url", so its type must be "http" or "sse", not "stdio".`,
      );
    }
    resolvedType = resolved;
  }

  if (typeof raw.url !== 'string' || raw.url.trim() === '') {
    throw new McpConfigError(`MCP server "${name}" has "url": expected an http or https URL.`);
  }

  let url: URL;
  try {
    url = new URL(raw.url);
  } catch {
    throw new McpConfigError(`MCP server "${name}" has "url": expected an http or https URL.`);
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new McpConfigError(
      `MCP server "${name}" has "url": unsupported scheme "${url.protocol}". Use http or https.`,
    );
  }

  if (url.username !== '' || url.password !== '') {
    throw new McpConfigError(
      `MCP server "${name}" has "url": credentials in the URL are not allowed. Put them in "headers" instead.`,
    );
  }

  const headers = raw.headers === undefined ? {} : readStringMap(name, 'headers', raw.headers, true);
  const auth = raw.auth === undefined ? undefined : readAuth(name, raw.auth);

  return auth === undefined
    ? { kind: resolvedType, url, headers }
    : { kind: resolvedType, url, headers, auth };
}
