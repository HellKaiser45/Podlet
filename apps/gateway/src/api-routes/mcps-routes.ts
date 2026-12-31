import { Elysia, t } from 'elysia';
import { auth as runOAuth, UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
import AppContainer from '../runtime';
import { isCascade, referencedBy } from '../system/usage';
import { McpConfigError, normalizeMcpConfig } from '../tools/mcp/config';
import { PodletOAuthProvider } from '../tools/mcp/oauth';

/**
 * Loose body schema shared by POST's `config` and PUT's body.
 *
 * Every field of both config families is declared OPTIONAL and `type` is a
 * plain string (not a union of the canonical keywords) so aliases like
 * `streamable-http` reach `normalizeMcpConfig`. Validation is single-sourced
 * there: it produces the user-facing message, whereas an Elysia `t.Union`
 * would reject a mixed remote/stdin body before our handler and answer 422
 * with its own wording.
 *
 * `auth` is declared but not described: Elysia strips a property it does not
 * know about, so the field has to be listed for the auth block to reach
 * `normalizeMcpConfig` (and mcp.json) at all — and it stays `t.Any()` so the
 * wording of an invalid auth block is the normalizer's, not Elysia's.
 */
const mcpConfigBody = t.Object({
  command: t.Optional(t.String()),
  args: t.Optional(t.Array(t.String())),
  env: t.Optional(t.Record(t.String(), t.String())),
  url: t.Optional(t.String()),
  headers: t.Optional(t.Record(t.String(), t.String())),
  type: t.Optional(t.String()),
  auth: t.Optional(t.Any()),
});

/** The page the browser lands on after the authorization server redirects back. */
const OAUTH_CALLBACK_HTML =
  '<html><body>Authorized — you can close this tab.<script>window.close()</script></body></html>';

const NO_AUTH_ERROR = (name: string) =>
  `MCP server "${name}" has no auth configuration. Add an "auth" block to use OAuth.`;

/** The three non-tool surfaces a running server advertises, as counts. */
type SurfaceCounts = {
  resources: number;
  resourceTemplates: number;
  prompts: number;
};

/** One entry of `GET /mcps/running`. */
type RunningEntry = {
  tools: string[];
  kind: 'stdio' | 'http' | 'sse';
  url?: string;
  authed: boolean;
  counts: SurfaceCounts;
};

/**
 * How many of each surface the instance carries. The slices are always arrays
 * on a connected instance, but a fake or older one may omit them: absent reads
 * as 0 rather than throwing.
 */
function surfaceCounts(instance: {
  resources?: unknown[];
  resourceTemplates?: unknown[];
  prompts?: unknown[];
}): SurfaceCounts {
  return {
    resources: instance.resources?.length ?? 0,
    resourceTemplates: instance.resourceTemplates?.length ?? 0,
    prompts: instance.prompts?.length ?? 0,
  };
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export default function mcpsRoutes(container: AppContainer) {
  // The OAuth redirect URL is built from the advertised origin, which only the
  // AppConfig knows: hand it to the manager once, here.
  container.mcpManager.setServerConfig?.(container.initConfig);

  return new Elysia({ prefix: '/mcps' })
    // GET all MCP configs (as stored in mcp.json — placeholders never resolved)
    .get('/all', () => container.mcpManager.mcps)

    // GET load-time validation failures per server name
    .get('/config-errors', () => container.mcpManager.configErrors)

    // GET running instances
    .get('/running', async () => {
      const running = container.mcpManager.runningInstances;
      const entries = Object.entries(running);
      // `authed` is a boolean asked of the OAuth provider ("is a token
      // stored?"). No token, no expiry and no scope is ever sent.
      const authed = await Promise.all(
        entries.map(([name]) => container.mcpManager.isAuthorized(name)),
      );
      const result: Record<string, RunningEntry> = {};
      entries.forEach(([name, instance], index) => {
        const entry: RunningEntry = {
          tools: instance.tools.map(t => 'function' in t ? t.function.name : t.custom.name),
          kind: instance.kind,
          authed: authed[index] === true,
          counts: surfaceCounts(instance),
        };
        if (instance.url !== undefined) entry.url = instance.url;
        result[name] = entry;
      });
      return result;
    })

    // GET OAuth callback — the authorization server redirects the browser here.
    // Registered before `/:name` so the static path is never read as a server
    // name. The `state` is the CSRF binding: it must belong to a pending flow
    // this gateway started, otherwise the answer is 400 and nothing happens at
    // all (no exchange, no file write).
    .get('/oauth/callback', async ({ query, set }) => {
      const code = typeof query.code === 'string' ? query.code : '';
      const state = typeof query.state === 'string' ? query.state : '';

      const name = state === '' ? undefined : await container.mcpManager.findOAuthServer(state);
      if (!name || code === '') {
        set.status = 400;
        return { error: 'invalid authorization response' };
      }

      let serverUrl: URL;
      let provider: Awaited<ReturnType<typeof container.mcpManager.oauthProvider>> | undefined;
      try {
        const raw = container.mcpManager.mcps[name];
        if (raw === undefined) throw new Error(NO_AUTH_ERROR(name));
        const cfg = normalizeMcpConfig(name, raw);
        if (cfg.kind === 'stdio' || !cfg.auth) throw new Error(NO_AUTH_ERROR(name));
        serverUrl = cfg.url;
        provider = await container.mcpManager.oauthProvider(name);
      } catch (e) {
        set.status = 400;
        return { error: errorMessage(e) };
      }
      if (!provider) {
        set.status = 400;
        return { error: NO_AUTH_ERROR(name) };
      }

      try {
        // Exchanges the code (PKCE verifier from the provider) and stores the
        // tokens in the provider's own file. The result is never sent back.
        await runOAuth(provider, { serverUrl, authorizationCode: code });
      } catch (e) {
        set.status = 502;
        return { error: errorMessage(e) };
      }

      set.headers['content-type'] = 'text/html; charset=utf-8';
      return OAUTH_CALLBACK_HTML;
    })

    // GET single MCP config
    .get('/:name', ({ params, set }) => {
      const mcp = container.mcpManager.mcps[params.name];
      if (!mcp) {
        set.status = 404;
        return { error: 'MCP not found' };
      }
      return { name: params.name, ...mcp };
    })

    // GET the non-tool surfaces of ONE running server: its resources, resource
    // templates and prompts, exactly as the instance discovered them at connect
    // time. Read-only inspection — nothing here makes a resource callable by an
    // agent.
    //
    // The configured check comes first, like the neighbouring `GET /:name`,
    // `PUT`, `DELETE` and `/start` routes: an unknown name is `MCP not found`,
    // a known but stopped one is `MCP not running` (the wording `/stop` uses).
    .get('/:name/resources', ({ params, set }) => {
      if (!container.mcpManager.mcps[params.name]) {
        set.status = 404;
        return { error: 'MCP not found' };
      }
      const instance = container.mcpManager.runningInstances[params.name];
      if (!instance) {
        set.status = 404;
        return { error: 'MCP not running' };
      }
      return {
        resources: instance.resources ?? [],
        resourceTemplates: instance.resourceTemplates ?? [],
        prompts: instance.prompts ?? [],
      };
    })

    // POST create MCP config
    .post('/', async ({ body, set }) => {
      try {
        const config = await container.mcpManager.createConfig(body.name, body.config as any);
        set.status = 201;
        return { name: body.name, ...config };
      } catch (e: any) {
        if (e instanceof McpConfigError) {
          set.status = 400;
          return { error: e.message };
        }
        if (typeof e?.message === 'string' && e.message.startsWith('MCP already exists')) {
          set.status = 409;
          return { error: e.message };
        }
        set.status = 500;
        return { error: errorMessage(e) };
      }
    }, {
      body: t.Object({
        name: t.String(),
        config: mcpConfigBody,
      })
    })

    // PUT update MCP config
    .put('/:name', async ({ params, body, set }) => {
      if (!container.mcpManager.mcps[params.name]) {
        set.status = 404;
        return { error: 'MCP not found' };
      }
      try {
        const config = await container.mcpManager.updateConfig(params.name, body as any);
        return { name: params.name, ...config };
      } catch (e: any) {
        if (e instanceof McpConfigError) {
          set.status = 400;
          return { error: e.message };
        }
        set.status = 500;
        return { error: errorMessage(e) };
      }
    }, {
      body: mcpConfigBody,
    })

    // DELETE MCP config
    .delete('/:name', async ({ params, query, set }) => {
      if (!container.mcpManager.mcps[params.name]) {
        set.status = 404;
        return { error: 'MCP not found' };
      }

      const refs = referencedBy(container.agentManager.agents, 'mcp', params.name);
      const cascade = isCascade(query.cascade);

      if (refs.length > 0 && !cascade) {
        set.status = 409;
        return { error: `MCP is used by ${refs.length} agent(s)`, referencedBy: refs };
      }

      if (cascade) {
        for (const agentId of refs) {
          const agent = container.agentManager.agents[agentId];
          try {
            await container.agentManager.update(agentId, {
              mcps: (agent?.mcps ?? []).filter((m) => m !== params.name),
            });
          } catch (e) {
            console.warn(`[mcps] failed to detach MCP ${params.name} from agent ${agentId}`, e);
          }
        }
      }

      try {
        await container.mcpManager.deleteConfig(params.name);
        return cascade ? { success: true, detachedFrom: refs } : { success: true };
      } catch (e: any) {
        set.status = 404;
        return { error: e.message };
      }
    }, {
      query: t.Object({ cascade: t.Optional(t.Boolean()) })
    })

    // POST start MCP server
    .post('/:name/start', async ({ params, set }) => {
      if (!container.mcpManager.mcps[params.name]) {
        set.status = 404;
        return { error: 'MCP not found' };
      }
      try {
        await container.mcpManager.startserver(params.name);
        return { success: true };
      } catch (e: unknown) {
        // The SDK's `UnauthorizedError` is the one failure the UI can act on:
        // the server is reachable but wants an OAuth authorization first. It is
        // the only case that is not a 500, and the only one carrying
        // `needsAuth`, so the client can offer the Authorize button.
        if (e instanceof UnauthorizedError) {
          set.status = 401;
          return { error: e.message, needsAuth: true };
        }
        set.status = 500;
        return { error: errorMessage(e) };
      }
    })

    // POST begin the OAuth flow for one remote server.
    //
    // `auth()` either finishes on its own (a stored refresh token was exchanged,
    // or a client_credentials token was fetched → `{ authorized: true }`) or
    // hands back an authorization URL for the UI to open
    // (→ `{ authorizeUrl }`). The gateway never opens a browser itself.
    .post('/:name/auth', async ({ params, set }) => {
      const raw = container.mcpManager.mcps[params.name];
      if (!raw) {
        set.status = 404;
        return { error: 'MCP not found' };
      }

      let serverUrl: URL;
      try {
        const cfg = normalizeMcpConfig(params.name, raw);
        if (cfg.kind === 'stdio' || !cfg.auth) {
          set.status = 400;
          return { error: NO_AUTH_ERROR(params.name) };
        }
        serverUrl = cfg.url;
      } catch (e) {
        set.status = 400;
        return { error: errorMessage(e) };
      }

      let provider: Awaited<ReturnType<typeof container.mcpManager.oauthProvider>>;
      try {
        provider = await container.mcpManager.oauthProvider(params.name);
      } catch (e) {
        // A missing secret behind a client_credentials `${VAR}` is a config
        // problem, not an authorization-server failure.
        set.status = 400;
        return { error: errorMessage(e) };
      }
      if (!provider) {
        set.status = 400;
        return { error: NO_AUTH_ERROR(params.name) };
      }

      try {
        const result = await runOAuth(provider, { serverUrl });
        if (result === 'AUTHORIZED') return { authorized: true };

        const authorizeUrl =
          provider instanceof PodletOAuthProvider
            ? await provider.pendingAuthorizeUrl()
            : undefined;
        if (!authorizeUrl) {
          set.status = 502;
          return { error: 'The authorization server did not return an authorization URL.' };
        }
        return { authorizeUrl };
      } catch (e) {
        // An OAuth error carries the authorization server's own message; it is
        // the only thing echoed, and it can hold no token (the flow failed).
        set.status = 502;
        return { error: errorMessage(e) };
      }
    })

    // POST stop MCP server
    .post('/:name/stop', async ({ params, set }) => {
      if (!container.mcpManager.runningInstances[params.name]) {
        set.status = 404;
        return { error: 'MCP not running' };
      }
      await container.mcpManager.stop(params.name);
      return { success: true };
    })
}
