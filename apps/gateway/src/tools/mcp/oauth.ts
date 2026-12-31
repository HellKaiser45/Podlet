import { createHash, randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import type { OAuthClientProvider, OAuthDiscoveryState } from '@modelcontextprotocol/sdk/client/auth.js';

/**
 * OAuth 2.1 client state for remote MCP servers, gateway side.
 *
 * The protocol itself lives in `@modelcontextprotocol/sdk/client/auth.js`; this
 * module only supplies the `OAuthClientProvider` the SDK drives, backed by one
 * JSON file per server at `<podletDir>/mcp-auth/<name>.json`. That keeps the
 * registration, the tokens and the pending CSRF state across a gateway restart
 * and keeps every server's credentials in its own file, so two providers can
 * never read or overwrite each other's state.
 *
 * Nothing here logs, returns or otherwise exposes a token: the record is read
 * and written field by field, and the only value a route ever gets back is the
 * authorization URL (which carries a PKCE challenge, never a token).
 */

/** Path the authorization server redirects back to, under the gateway origin. */
export const OAUTH_CALLBACK_PATH = '/mcps/oauth/callback';

/** `<podletDir>/mcp-auth`, 0700. */
const AUTH_DIR_NAME = 'mcp-auth';

/** Matches `loadConfig()` in `@podlet/config` when `server.port` is unset. */
const DEFAULT_GATEWAY_PORT = 3000;

/** A server name that is safe to use verbatim as a file name. */
const SAFE_FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export function mcpAuthDir(podletDir: string): string {
  return join(podletDir, AUTH_DIR_NAME);
}

/**
 * The file name for one server. A plain name is used verbatim (`linear.json`);
 * anything exotic is sanitized and suffixed with a hash of the original name
 * so two different names can never collide and a name can never traverse out
 * of the auth directory.
 */
export function authFileName(serverName: string): string {
  if (SAFE_FILE_NAME.test(serverName)) return `${serverName}.json`;
  const safe = serverName.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64) || 'server';
  const digest = createHash('sha256').update(serverName).digest('hex').slice(0, 12);
  return `${safe}-${digest}.json`;
}

/**
 * The redirect URL this gateway registers with an authorization server.
 *
 * It is the advertised origin (`server.publicUrl` when configured) plus the
 * callback path, and the loopback address on the configured port otherwise.
 * Loopback — not the LAN address that `resolvePublicUrl` would pick — is the
 * right fallback here: the auth guard refuses a loopback peer that presents a
 * non-loopback `Host` (its DNS-rebinding rule), so a browser on this machine
 * following a LAN-IP redirect would be answered 403 before reaching the route.
 */
export function oauthRedirectUrl(config?: { publicUrl?: string; port?: number }): string {
  const port =
    typeof config?.port === 'number' && Number.isInteger(config.port) && config.port > 0
      ? config.port
      : DEFAULT_GATEWAY_PORT;
  const advertised = typeof config?.publicUrl === 'string' ? config.publicUrl.trim() : '';
  const base = (advertised !== '' ? advertised : `http://127.0.0.1:${port}`).replace(/\/+$/, '');
  return `${base}${OAUTH_CALLBACK_PATH}`;
}

/**
 * The on-disk record. Field names only — every value except `serverName` is a
 * credential or a credential-adjacent secret and must never be logged or sent.
 *
 *  - `serverName`          which server this file belongs to (the file name is
 *                          sanitized, so the state lookup needs the raw name)
 *  - `clientInformation`   the dynamic client registration (client_id, …)
 *  - `tokens`              access_token / refresh_token / expiry
 *  - `codeVerifier`        PKCE verifier for the pending exchange
 *  - `discoveryState`      RFC 9728 + authorization server metadata cache
 *  - `state`               the CSRF value the callback route binds against
 *  - `authorizeUrl`        where the browser must be sent
 */
export type StoredOAuthRecord = {
  serverName?: string;
  clientInformation?: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
  codeVerifier?: string;
  discoveryState?: OAuthDiscoveryState;
  state?: string;
  authorizeUrl?: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * One read-modify-write at a time per file. Two requests can land on the same
 * provider (a start and an authorize click), and a lost update would drop a
 * freshly stored token or the CSRF state.
 */
const writeChains = new Map<string, Promise<unknown>>();

async function withFileLock<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = writeChains.get(key) ?? Promise.resolve();
  const run = previous.then(task, task);
  const settled: Promise<unknown> = run.then(
    () => undefined,
    () => undefined,
  );
  writeChains.set(key, settled);
  settled.then(() => {
    if (writeChains.get(key) === settled) writeChains.delete(key);
  });
  return run;
}

/**
 * The `OAuthClientProvider` for one remote MCP server.
 *
 * Every getter reads the file, every setter does read-modify-write, so two
 * providers (or two gateway processes) never share state and a restart keeps
 * the registration and the tokens. The instance itself caches nothing.
 */
export class PodletOAuthProvider implements OAuthClientProvider {
  readonly serverName: string;
  private readonly dir: string;
  private readonly filePath: string;
  private redirectSource: () => string;

  constructor(podletDir: string, serverName: string, redirect: string | (() => string)) {
    this.serverName = serverName;
    this.dir = mcpAuthDir(podletDir);
    this.filePath = join(this.dir, authFileName(serverName));
    this.redirectSource = typeof redirect === 'function' ? redirect : () => redirect;
  }

  /** Path of the backing file. The file name only — it holds no credential. */
  get storagePath(): string {
    return this.filePath;
  }

  /**
   * Refreshes where the redirect URL comes from. A provider is created on the
   * first connect, which may happen before the advertised origin is known, so
   * the caller that builds one from config passes a getter.
   */
  setRedirectSource(redirect: string | (() => string)): void {
    this.redirectSource = typeof redirect === 'function' ? redirect : () => redirect;
  }

  get redirectUrl(): string {
    return this.redirectSource();
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: 'Podlet',
      redirect_uris: [this.redirectUrl],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      // Public client: the gateway runs on the user's own machine and cannot
      // keep a client secret, which is exactly what PKCE is for.
      token_endpoint_auth_method: 'none',
    };
  }

  /**
   * A fresh CSRF value, persisted so the callback route can find this server
   * from the `state` the authorization server echoes back.
   */
  async state(): Promise<string> {
    const value = randomBytes(24).toString('hex');
    await this.mutate((record) => ({ ...record, state: value }));
    return value;
  }

  /**
   * The SDK's "send the user agent here" hook. This runs inside the gateway,
   * which has no browser: the URL is stored and `POST /mcps/:name/auth` returns
   * it to the UI, which is what actually opens the tab.
   */
  async redirectToAuthorization(authorizationUrl: URL): Promise<void> {
    await this.mutate((record) => ({ ...record, authorizeUrl: authorizationUrl.toString() }));
  }

  /** The URL captured by the last `redirectToAuthorization`, if a flow is pending. */
  async pendingAuthorizeUrl(): Promise<string | undefined> {
    const record = await this.read();
    return typeof record.authorizeUrl === 'string' ? record.authorizeUrl : undefined;
  }

  async clientInformation(): Promise<OAuthClientInformationMixed | undefined> {
    return (await this.read()).clientInformation;
  }

  async saveClientInformation(clientInformation: OAuthClientInformationMixed): Promise<void> {
    await this.mutate((record) => ({ ...record, clientInformation }));
  }

  async tokens(): Promise<OAuthTokens | undefined> {
    return (await this.read()).tokens;
  }

  async saveTokens(tokens: OAuthTokens): Promise<void> {
    // The pending authorization is consumed: its state must not be replayable
    // and its redirect URL would only send the browser back into a finished
    // flow. The PKCE verifier is kept until the next `state()` overwrites the
    // flow, because the SDK may retry the same code exchange once (on an
    // InvalidGrantError) and would need it again.
    await this.mutate((record) => {
      const next: StoredOAuthRecord = { ...record, tokens };
      delete next.state;
      delete next.authorizeUrl;
      return next;
    });
  }

  async saveCodeVerifier(codeVerifier: string): Promise<void> {
    await this.mutate((record) => ({ ...record, codeVerifier }));
  }

  async codeVerifier(): Promise<string> {
    const record = await this.read();
    if (typeof record.codeVerifier !== 'string' || record.codeVerifier === '') {
      throw new Error(
        `MCP server "${this.serverName}" has no pending authorization (no PKCE verifier stored). Start the authorization again.`,
      );
    }
    return record.codeVerifier;
  }

  async saveDiscoveryState(state: OAuthDiscoveryState): Promise<void> {
    await this.mutate((record) => ({ ...record, discoveryState: state }));
  }

  async discoveryState(): Promise<OAuthDiscoveryState | undefined> {
    return (await this.read()).discoveryState;
  }

  /**
   * Called by the SDK when the server rejects a credential. `client` drops the
   * registration, `tokens` the access/refresh pair, `verifier` the PKCE
   * verifier, `discovery` the cached metadata, `all` everything.
   */
  async invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery'): Promise<void> {
    await this.mutate((record) => {
      const next: StoredOAuthRecord = { ...record };
      if (scope === 'all' || scope === 'client') delete next.clientInformation;
      if (scope === 'all' || scope === 'tokens') delete next.tokens;
      if (scope === 'all' || scope === 'verifier') delete next.codeVerifier;
      if (scope === 'all' || scope === 'discovery') delete next.discoveryState;
      if (scope === 'all') {
        delete next.state;
        delete next.authorizeUrl;
      }
      return next;
    });
  }

  /** True when a stored token exists for this server. The token itself stays here. */
  async hasStoredTokens(): Promise<boolean> {
    return (await this.read()).tokens !== undefined;
  }

  private async read(): Promise<StoredOAuthRecord> {
    try {
      const parsed: unknown = JSON.parse(await readFile(this.filePath, 'utf8'));
      return isRecord(parsed) ? (parsed as StoredOAuthRecord) : {};
    } catch {
      // Missing, unreadable or corrupt: the server simply has no stored state,
      // which is what a first connect looks like.
      return {};
    }
  }

  private async mutate(apply: (current: StoredOAuthRecord) => StoredOAuthRecord): Promise<void> {
    await withFileLock(this.filePath, async () => {
      const next = apply(await this.read());
      await this.write(next);
    });
  }

  /**
   * Temp file + rename in the same directory, exactly like
   * `SecretsManager.writeEnv`: a crash mid-write can never leave a truncated
   * record (which would silently drop a valid token), and the record is
   * created 0600 in a 0700 directory because it holds live bearer tokens.
   */
  private async write(record: StoredOAuthRecord): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    // umask can strip bits from the creation mode; set them explicitly.
    await chmod(this.dir, 0o700);

    const body = JSON.stringify({ serverName: this.serverName, ...record }, null, 2);
    const tmp = `${this.filePath}.${process.pid}.${Date.now().toString(36)}.tmp`;
    try {
      await writeFile(tmp, body, { encoding: 'utf8', mode: 0o600 });
      await chmod(tmp, 0o600);
      await rename(tmp, this.filePath);
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
  }
}

/** One provider per server name, so the route and the transport share a view. */
const providers = new Map<string, PodletOAuthProvider>();

export function getOAuthProvider(
  podletDir: string,
  serverName: string,
  redirect: string | (() => string),
): PodletOAuthProvider {
  const key = join(mcpAuthDir(podletDir), authFileName(serverName));
  const existing = providers.get(key);
  if (existing) {
    // Keep the redirect source current: the first caller may not have known
    // the advertised origin yet.
    existing.setRedirectSource(redirect);
    return existing;
  }
  const provider = new PodletOAuthProvider(podletDir, serverName, redirect);
  providers.set(key, provider);
  return provider;
}

/** Drops the cached instances. The state lives in the files, so nothing is lost. */
export function resetOAuthProviders(): void {
  providers.clear();
}

/**
 * Which server is a pending authorization for? The callback route only has the
 * `state` the authorization server echoed back, so the value is matched against
 * every stored record. Returns the server name, or undefined when no pending
 * flow carries that state — the caller answers 400 and does nothing else.
 */
export async function findOAuthServerByState(
  podletDir: string,
  state: string,
): Promise<string | undefined> {
  if (typeof state !== 'string' || state === '') return undefined;

  const dir = mcpAuthDir(podletDir);
  let entries: string[];
  try {
    entries = (await readdir(dir)).filter((entry) => entry.endsWith('.json'));
  } catch {
    return undefined;
  }

  for (const entry of entries) {
    try {
      const parsed: unknown = JSON.parse(await readFile(join(dir, entry), 'utf8'));
      if (!isRecord(parsed)) continue;
      if (parsed.state === state && typeof parsed.serverName === 'string') {
        return parsed.serverName;
      }
    } catch {
      // A corrupt or half-written record cannot match; keep looking.
      continue;
    }
  }

  return undefined;
}

export default PodletOAuthProvider;
