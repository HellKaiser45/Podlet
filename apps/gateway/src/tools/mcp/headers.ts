import { NAME_PATTERN } from '../../system/secrets';
import type { SecretsManager } from '../../system/secrets';

/**
 * Header values for remote MCP servers never carry the token itself: mcp.json
 * holds a `${SECRET_NAME}` placeholder and the value is resolved out of
 * `<podletDir>/.env` here, right before the transport is created. That keeps the
 * token out of mcp.json, out of git and out of every API response.
 *
 * Resolution is deliberately NOT cached. The contract is "call once at connect
 * and hand the result to the transport": a cached value would keep a rotated or
 * revoked secret alive inside the process, and the single call per connect is
 * cheap enough that a cache buys nothing.
 */

/** `${NAME}` as written in mcp.json. The inner name is validated separately. */
const PLACEHOLDER = /\$\{([^}]*)\}/g;

/**
 * The unique placeholder names a header map references, in first-seen order.
 * Used for UI and diagnostics ("this server needs these secrets") without
 * touching the secrets themselves.
 */
export function headerSecretNames(headers: Record<string, string>): string[] {
  const names: string[] = [];
  const seen = new Set<string>();

  for (const value of Object.values(headers ?? {})) {
    if (typeof value !== 'string') continue;
    for (const match of value.matchAll(PLACEHOLDER)) {
      const name = match[1]!;
      if (seen.has(name)) continue;
      seen.add(name);
      names.push(name);
    }
  }

  return names;
}

/**
 * Substitutes every `${NAME}` occurrence in every header value. A `${...}` token
 * whose inner name is not a valid secret name is a config error, not a literal,
 * so a lowercase `${my_token}` typo is caught instead of sent as-is.
 *
 * No error message and no log ever contains a resolved value, and the caller's
 * object is left untouched (a fresh object is returned).
 */
export async function resolveHeaders(
  headers: Record<string, string>,
  secrets: Pick<SecretsManager, 'get'>,
  serverName: string,
): Promise<Record<string, string>> {
  const resolved: Record<string, string> = {};
  if (!headers) return resolved;

  for (const [header, rawValue] of Object.entries(headers)) {
    const value = typeof rawValue === 'string' ? rawValue : '';

    let out = '';
    let last = 0;
    for (const match of value.matchAll(PLACEHOLDER)) {
      const token = match[0];
      const name = match[1]!;
      if (!NAME_PATTERN.test(name)) {
        throw new Error(
          `MCP server "${serverName}" header "${header}" uses ${token}, which is not a valid secret name. ` +
            'Secret names are uppercase letters, digits and underscores, starting with a letter.',
        );
      }

      const secret = await secrets.get(name);
      if (secret === null || secret.trim() === '') {
        throw new Error(
          `MCP server "${serverName}" header "${header}" needs the secret ${name}, which is not set. ` +
            'Add it in Settings → Secrets.',
        );
      }
      if (/[\r\n]/.test(secret)) {
        throw new Error(
          `MCP server "${serverName}" header "${header}" resolved to a value containing a line break, which is not allowed.`,
        );
      }

      out += value.slice(last, match.index) + secret;
      last = match.index! + token.length;
    }
    out += value.slice(last);

    // Guard against header injection from a literal value in mcp.json too.
    if (/[\r\n]/.test(out)) {
      throw new Error(
        `MCP server "${serverName}" header "${header}" resolved to a value containing a line break, which is not allowed.`,
      );
    }

    resolved[header] = out;
  }

  return resolved;
}
