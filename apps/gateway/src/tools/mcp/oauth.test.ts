import { describe, expect, test, afterEach } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { auth as runOAuth, UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js';
import MCPManager, { resolveMcpCommand } from './client';
import mcpsRoutes from '../../api-routes/mcps-routes';
import type AppContainer from '../../runtime';
import { normalizeMcpConfig } from './config';
import { createMcpTransport } from './transport';
import { PodletOAuthProvider, mcpAuthDir, resetOAuthProviders } from './oauth';

//===========================================================
// Throwaway authorization server (RFC 9728 + RFC 8414 + RFC 7591)
//===========================================================

type TokenRequest = {
  grantType: string | null;
  body: Record<string, string>;
  authorization: string | null;
};

type AuthServerStub = {
  origin: string;
  /** The MCP server URL this authorization server protects (set once it is up). */
  setResourceUrl(url: string): void;
  resourceMetadata(): Record<string, unknown>;
  isAccessToken(token: string): boolean;
  accessTokens: Set<string>;
  refreshTokens: Set<string>;
  registrations: Array<Record<string, unknown>>;
  tokenRequests: TokenRequest[];
  clientCredentials: { clientId: string; clientSecret: string };
  stop(): void;
};

function startAuthServer(): AuthServerStub {
  let origin = '';
  let resourceUrl = '';

  const clients = new Map<string, Set<string>>();
  const codes = new Map<string, { codeChallenge: string; redirectUri: string }>();
  const accessTokens = new Set<string>();
  const refreshTokens = new Set<string>();
  const registrations: Array<Record<string, unknown>> = [];
  const tokenRequests: TokenRequest[] = [];
  const clientCredentials = { clientId: 'podlet-cc-client', clientSecret: 'podlet-cc-secret' };

  const resourceMetadata = () => ({
    resource: resourceUrl,
    authorization_servers: [origin],
    scopes_supported: ['mcp'],
    bearer_methods_supported: ['header'],
  });

  const metadata = () => ({
    issuer: origin,
    authorization_endpoint: `${origin}/authorize`,
    token_endpoint: `${origin}/token`,
    registration_endpoint: `${origin}/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token', 'client_credentials'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_basic', 'client_secret_post'],
    code_challenge_methods_supported: ['S256'],
    scopes_supported: ['mcp'],
  });

  const issue = (withRefresh: boolean) => {
    const access = `at_${randomBytes(12).toString('hex')}`;
    accessTokens.add(access);
    const body: Record<string, unknown> = {
      access_token: access,
      token_type: 'Bearer',
      expires_in: 3600,
      scope: 'mcp',
    };
    if (withRefresh) {
      const refresh = `rt_${randomBytes(12).toString('hex')}`;
      refreshTokens.add(refresh);
      body.refresh_token = refresh;
    }
    return Response.json(body);
  };

  const oauthError = (status: number, error: string, description: string) =>
    Response.json({ error, error_description: description }, { status });

  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const url = new URL(req.url);
      const path = url.pathname;

      if (path.startsWith('/.well-known/oauth-protected-resource')) {
        return Response.json(resourceMetadata());
      }
      if (path === '/.well-known/oauth-authorization-server') {
        return Response.json(metadata());
      }

      if (path === '/register' && req.method === 'POST') {
        const body = (await req.json()) as Record<string, unknown>;
        registrations.push(body);
        const clientId = `client-${registrations.length}-${randomBytes(4).toString('hex')}`;
        const redirectUris = Array.isArray(body.redirect_uris) ? (body.redirect_uris as string[]) : [];
        clients.set(clientId, new Set(redirectUris));
        return Response.json(
          { ...body, client_id: clientId, token_endpoint_auth_method: 'none' },
          { status: 201 },
        );
      }

      if (path === '/authorize' && req.method === 'GET') {
        const params = url.searchParams;
        const redirectUri = params.get('redirect_uri') ?? '';
        const state = params.get('state');
        const challenge = params.get('code_challenge') ?? '';
        if (params.get('response_type') !== 'code' || challenge === '') {
          return oauthError(400, 'invalid_request', 'response_type=code and a PKCE challenge are required');
        }
        const code = `code_${randomBytes(8).toString('hex')}`;
        // The stub approves immediately: this test has no human to ask.
        codes.set(code, { codeChallenge: challenge, redirectUri });
        const location = new URL(redirectUri);
        location.searchParams.set('code', code);
        if (state !== null) location.searchParams.set('state', state);
        return new Response(null, { status: 302, headers: { Location: location.toString() } });
      }

      if (path === '/token' && req.method === 'POST') {
        const form = new URLSearchParams(await req.text());
        const body: Record<string, string> = {};
        for (const [k, v] of form) body[k] = v;
        const grantType = form.get('grant_type');
        tokenRequests.push({
          grantType,
          body,
          authorization: req.headers.get('authorization'),
        });

        if (grantType === 'authorization_code') {
          const code = form.get('code') ?? '';
          const record = codes.get(code);
          if (!record) return oauthError(400, 'invalid_grant', 'unknown authorization code');
          codes.delete(code);
          const verifier = form.get('code_verifier') ?? '';
          const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
          const challenge = Buffer.from(digest).toString('base64url');
          if (verifier === '' || challenge !== record.codeChallenge) {
            return oauthError(400, 'invalid_grant', 'PKCE verification failed');
          }
          return issue(true);
        }

        if (grantType === 'refresh_token') {
          const refresh = form.get('refresh_token') ?? '';
          if (!refreshTokens.has(refresh)) {
            return oauthError(400, 'invalid_grant', 'unknown refresh token');
          }
          return issue(true);
        }

        if (grantType === 'client_credentials') {
          const header = req.headers.get('authorization') ?? '';
          const expected =
            'Basic ' +
            Buffer.from(`${clientCredentials.clientId}:${clientCredentials.clientSecret}`).toString('base64');
          if (header !== expected) {
            return oauthError(401, 'invalid_client', 'client authentication failed');
          }
          return issue(false);
        }

        return oauthError(400, 'unsupported_grant_type', `unknown grant_type ${grantType}`);
      }

      return new Response('Not found', { status: 404 });
    },
  });

  origin = `http://127.0.0.1:${server.port}`;

  return {
    origin,
    setResourceUrl(url: string) {
      resourceUrl = url;
    },
    resourceMetadata,
    isAccessToken: (token: string) => accessTokens.has(token),
    accessTokens,
    refreshTokens,
    registrations,
    tokenRequests,
    clientCredentials,
    stop: () => {
      server.stop(true);
    },
  };
}

//===========================================================
// Throwaway MCP server that demands a bearer token
//===========================================================

type McpServerStub = {
  url: string;
  hits: Array<{ method: string; path: string; authorization: string | null }>;
  stop(): void;
};

function buildSdkServer(): Server {
  const server = new Server(
    { name: 'podlet-oauth-test-mcp', version: '1.0.0' },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: 'echo',
        description: 'Echo the text argument',
        inputSchema: {
          type: 'object' as const,
          properties: { text: { type: 'string' } },
          required: ['text'],
        },
      },
    ],
  }));

  server.setRequestHandler(
    CallToolRequestSchema,
    async (request: { params: { name: string; arguments?: Record<string, unknown> } }) => {
      const args = request.params.arguments ?? {};
      const result: CallToolResult = {
        content: [{ type: 'text', text: `echo:${typeof args.text === 'string' ? args.text : ''}` }],
      };
      return result;
    },
  );

  return server;
}

function startMcpServer(as: AuthServerStub): McpServerStub {
  const hits: Array<{ method: string; path: string; authorization: string | null }> = [];

  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const url = new URL(req.url);
      hits.push({
        method: req.method,
        path: url.pathname,
        authorization: req.headers.get('authorization'),
      });

      if (url.pathname.startsWith('/.well-known/oauth-protected-resource')) {
        return Response.json(as.resourceMetadata());
      }

      const header = req.headers.get('authorization') ?? '';
      const bearer = /^Bearer\s+(.+)$/i.exec(header)?.[1] ?? '';
      if (!as.isAccessToken(bearer)) {
        return new Response('Unauthorized', {
          status: 401,
          headers: {
            'WWW-Authenticate': `Bearer resource_metadata="${as.origin}/.well-known/oauth-protected-resource"`,
          },
        });
      }

      if (url.pathname !== '/mcp') return new Response('Not found', { status: 404 });
      // A Streamable HTTP server with no standalone GET stream.
      if (req.method === 'GET') return new Response('Method not allowed', { status: 405 });
      if (req.method === 'DELETE') return new Response(null, { status: 200 });
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });

      const mcpServer = buildSdkServer();
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      await mcpServer.connect(transport);
      try {
        return await transport.handleRequest(req);
      } finally {
        await mcpServer.close();
      }
    },
  });

  const url = `http://127.0.0.1:${server.port}/mcp`;
  as.setResourceUrl(url);
  return { url, hits, stop: () => server.stop(true) };
}

//===========================================================
// Harness
//===========================================================

/** The origin the test gateway advertises (never actually contacted). */
const GATEWAY_PUBLIC_URL = 'http://127.0.0.1:3000';
const GATEWAY_PORT = 3000;

const cleanup: Array<() => void> = [];

afterEach(() => {
  while (cleanup.length > 0) cleanup.pop()!();
  resetOAuthProviders();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'podlet-mcp-oauth-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function createManager(servers: Record<string, unknown>): Promise<{ dir: string; manager: MCPManager }> {
  const dir = tempDir();
  writeFileSync(join(dir, 'mcp.json'), JSON.stringify({ mcpServers: servers }));
  const manager = new MCPManager(dir);
  await manager.init();
  manager.setServerConfig({ publicUrl: GATEWAY_PUBLIC_URL, port: GATEWAY_PORT });
  return { dir, manager };
}

function makeApp(dir: string, manager: MCPManager) {
  const container = {
    mcpManager: manager,
    agentManager: { agents: {} },
    initConfig: {
      podletDir: dir,
      publicUrl: GATEWAY_PUBLIC_URL,
      port: GATEWAY_PORT,
    },
  } as unknown as AppContainer;
  return mcpsRoutes(container);
}

function storedRecord(dir: string, name: string): Record<string, any> {
  return JSON.parse(readFileSync(join(mcpAuthDir(dir), `${name}.json`), 'utf8'));
}

/** Runs the authorize step and returns the code the authorization server issued. */
async function authorizeAndGetCode(authorizeUrl: string): Promise<{ code: string; state: string | null }> {
  const url = new URL(authorizeUrl);
  const res = await fetch(authorizeUrl, { redirect: 'manual' });
  expect(res.status).toBe(302);
  const location = new URL(res.headers.get('location')!);
  const code = location.searchParams.get('code');
  expect(typeof code).toBe('string');
  return { code: code!, state: url.searchParams.get('state') };
}

//===========================================================
// Tests
//===========================================================

describe('OAuth for remote MCP servers', () => {
  test('flow: authorize → code exchange → connect → list → call', async () => {
    const as = startAuthServer();
    cleanup.push(() => as.stop());
    const mcp = startMcpServer(as);
    cleanup.push(() => mcp.stop());

    const { dir, manager } = await createManager({
      remote: { type: 'http', url: mcp.url, auth: { method: 'oauth' } },
    });

    const provider = await manager.oauthProvider('remote');
    expect(provider).toBeInstanceOf(PodletOAuthProvider);
    if (!(provider instanceof PodletOAuthProvider)) throw new Error('expected the Podlet provider');

    // 1. First step: discovery + dynamic registration + authorization URL.
    const step1 = await runOAuth(provider, { serverUrl: mcp.url });
    expect(step1).toBe('REDIRECT');
    expect(as.registrations.length).toBe(1);
    expect(as.registrations[0]!.client_name).toBe('Podlet');

    const authorizeUrl = await provider.pendingAuthorizeUrl();
    expect(typeof authorizeUrl).toBe('string');
    const parsedAuthorize = new URL(authorizeUrl!);
    expect(parsedAuthorize.origin + parsedAuthorize.pathname).toBe(`${as.origin}/authorize`);
    expect(parsedAuthorize.searchParams.get('code_challenge_method')).toBe('S256');
    expect(parsedAuthorize.searchParams.get('redirect_uri')).toBe(
      `${GATEWAY_PUBLIC_URL}/mcps/oauth/callback`,
    );
    const state = parsedAuthorize.searchParams.get('state');
    expect(typeof state).toBe('string');
    // The state the SDK generated was persisted, so the callback route can find it.
    expect(storedRecord(dir, 'remote').state).toBe(state!);

    // 2. The browser approves; the authorization server redirects with a code.
    const { code, state: echoedState } = await authorizeAndGetCode(authorizeUrl!);
    expect(echoedState).toBe(state);

    // 3. The code is exchanged; tokens land in the provider's own file.
    const step2 = await runOAuth(provider, { serverUrl: mcp.url, authorizationCode: code });
    expect(step2).toBe('AUTHORIZED');
    expect(as.tokenRequests.some((r) => r.grantType === 'authorization_code')).toBe(true);

    const authDir = mcpAuthDir(dir);
    expect(statSync(authDir).mode & 0o777).toBe(0o700);
    const fileMode = statSync(join(authDir, 'remote.json')).mode & 0o777;
    expect(fileMode).toBe(0o600);

    const record = storedRecord(dir, 'remote');
    expect(typeof record.tokens.access_token).toBe('string');
    expect(typeof record.tokens.refresh_token).toBe('string');
    expect(as.isAccessToken(record.tokens.access_token)).toBe(true);
    // The pending authorization was consumed.
    expect(record.state).toBeUndefined();
    expect(record.authorizeUrl).toBeUndefined();

    // 4. The manager connects with the stored token, lists the tool and calls it.
    await manager.startserver('remote');
    expect(manager.runningInstances['remote']?.kind).toBe('http');
    const toolNames = manager
      .getTools(['remote'])
      .map((tool) => (tool.type === 'function' ? tool.function.name : ''));
    expect(toolNames).toContain('remote_echo');

    const message = await manager.call('remote_echo', 'call-1', { text: 'hello' }, undefined, dir);
    if (message.role !== 'tool') throw new Error('expected a tool message');
    expect(message.content as string).toContain('echo:hello');

    // Every request the MCP server saw after the token was issued carried it.
    expect(
      mcp.hits.some((hit) => hit.authorization === `Bearer ${record.tokens.access_token}`),
    ).toBe(true);
    await manager.stopAll();
  });

  test('a 401 without a stored token surfaces as UnauthorizedError, unwrapped, with no probe', async () => {
    const as = startAuthServer();
    cleanup.push(() => as.stop());
    const mcp = startMcpServer(as);
    cleanup.push(() => mcp.stop());

    const { manager } = await createManager({
      remote: { type: 'http', url: mcp.url, auth: { method: 'oauth' } },
    });

    let caught: unknown;
    try {
      await manager.startserver('remote');
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(UnauthorizedError);
    expect((caught as Error).message).not.toMatch(/\n\s+at\s/);
    expect(manager.runningInstances['remote']).toBeUndefined();

    // No wrong-transport probe: exactly one POST to the MCP endpoint.
    const posts = mcp.hits.filter((hit) => hit.method === 'POST' && hit.path === '/mcp');
    expect(posts.length).toBe(1);
    // The registration from the failed flow is kept, so a retry does not re-register.
    expect(as.registrations.length).toBe(1);
  });

  test('POST /mcps/:name/auth answers 404 for an unknown name and 400 without an auth block', async () => {
    const dir = tempDir();
    writeFileSync(
      join(dir, 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          plain: { type: 'http', url: 'https://example.test/mcp' },
          local: { command: 'sh', args: ['-c', 'exit 0'] },
        },
      }),
    );
    const manager = new MCPManager(dir);
    await manager.init();
    const app = makeApp(dir, manager);

    const unknown = await app.handle(
      new Request('http://localhost/mcps/nope/auth', { method: 'POST' }),
    );
    expect(unknown.status).toBe(404);

    const noAuth = await app.handle(
      new Request('http://localhost/mcps/plain/auth', { method: 'POST' }),
    );
    expect(noAuth.status).toBe(400);
    expect(typeof ((await noAuth.json()) as any).error).toBe('string');

    const stdio = await app.handle(
      new Request('http://localhost/mcps/local/auth', { method: 'POST' }),
    );
    expect(stdio.status).toBe(400);
  });

  test('POST /mcps/:name/auth returns { authorizeUrl } and the callback route completes the flow', async () => {
    const as = startAuthServer();
    cleanup.push(() => as.stop());
    const mcp = startMcpServer(as);
    cleanup.push(() => mcp.stop());

    const { dir, manager } = await createManager({
      remote: { type: 'http', url: mcp.url, auth: { method: 'oauth' } },
    });
    const app = makeApp(dir, manager);

    const startRes = await app.handle(
      new Request('http://localhost/mcps/remote/auth', { method: 'POST' }),
    );
    expect(startRes.status).toBe(200);
    const startBody = (await startRes.json()) as any;
    expect(typeof startBody.authorizeUrl).toBe('string');
    // The response carries the authorization URL only — never a token.
    expect(Object.keys(startBody)).toEqual(['authorizeUrl']);

    const state = new URL(startBody.authorizeUrl).searchParams.get('state')!;
    const { code } = await authorizeAndGetCode(startBody.authorizeUrl);

    // A wrong state is refused and nothing happens: no token is stored.
    const badRes = await app.handle(
      new Request(`http://localhost/mcps/oauth/callback?code=${code}&state=deadbeef`, {
        method: 'GET',
      }),
    );
    expect(badRes.status).toBe(400);
    expect(storedRecord(dir, 'remote').tokens).toBeUndefined();
    expect(as.tokenRequests.length).toBe(0);

    // The real callback exchanges the code and answers a self-closing page.
    const goodRes = await app.handle(
      new Request(
        `http://localhost/mcps/oauth/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`,
        { method: 'GET' },
      ),
    );
    expect(goodRes.status).toBe(200);
    expect(goodRes.headers.get('content-type')).toContain('text/html');
    const html = await goodRes.text();
    expect(html).toBe(
      '<html><body>Authorized — you can close this tab.<script>window.close()</script></body></html>',
    );

    const record = storedRecord(dir, 'remote');
    expect(as.isAccessToken(record.tokens.access_token)).toBe(true);
    // The page never carries the token.
    expect(html).not.toContain(record.tokens.access_token);
    expect(html).not.toContain(record.tokens.refresh_token!);
  });

  test('GET /mcps/running reports authed without leaking a token', async () => {
    const as = startAuthServer();
    cleanup.push(() => as.stop());
    const mcp = startMcpServer(as);
    cleanup.push(() => mcp.stop());

    const { dir, manager } = await createManager({
      remote: { type: 'http', url: mcp.url, auth: { method: 'oauth' } },
    });
    const app = makeApp(dir, manager);

    // Authorize through the routes, exactly as the UI does.
    const startRes = await app.handle(
      new Request('http://localhost/mcps/remote/auth', { method: 'POST' }),
    );
    const { authorizeUrl } = (await startRes.json()) as any;
    const { code } = await authorizeAndGetCode(authorizeUrl);
    const state = new URL(authorizeUrl).searchParams.get('state')!;
    await app.handle(
      new Request(`http://localhost/mcps/oauth/callback?code=${code}&state=${state}`),
    );

    const accessToken = storedRecord(dir, 'remote').tokens.access_token as string;

    manager.runningInstances['remote'] = {
      client: {} as any,
      tools: [],
      kind: 'http',
      url: mcp.url,
    };
    manager.runningInstances['local'] = {
      client: {} as any,
      tools: [],
      kind: 'stdio',
    };

    const runningRes = await app.handle(new Request('http://localhost/mcps/running'));
    const text = await runningRes.text();
    const running = JSON.parse(text);
    expect(running.remote).toEqual({
      tools: [],
      kind: 'http',
      url: mcp.url,
      authed: true,
      counts: { resources: 0, resourceTemplates: 0, prompts: 0 },
    });
    expect(running.local).toEqual({
      tools: [],
      kind: 'stdio',
      authed: false,
      counts: { resources: 0, resourceTemplates: 0, prompts: 0 },
    });
    expect(text).not.toContain(accessToken);
  });

  test('client_credentials resolves ${VAR} placeholders and connects', async () => {
    const as = startAuthServer();
    cleanup.push(() => as.stop());
    const mcp = startMcpServer(as);
    cleanup.push(() => mcp.stop());

    const { dir, manager } = await createManager({
      remote: {
        type: 'http',
        url: mcp.url,
        auth: {
          method: 'client_credentials',
          clientId: '${MCP_CLIENT_ID}',
          clientSecret: '${MCP_CLIENT_SECRET}',
        },
      },
    });
    writeFileSync(
      join(dir, '.env'),
      `MCP_CLIENT_ID='${as.clientCredentials.clientId}'\nMCP_CLIENT_SECRET='${as.clientCredentials.clientSecret}'\n`,
    );

    await manager.startserver('remote');
    expect(manager.runningInstances['remote']?.kind).toBe('http');

    const ccRequest = as.tokenRequests.find((r) => r.grantType === 'client_credentials');
    expect(ccRequest).toBeDefined();
    expect(ccRequest!.authorization).toBe(
      'Basic ' +
        Buffer.from(`${as.clientCredentials.clientId}:${as.clientCredentials.clientSecret}`).toString(
          'base64',
        ),
    );

    const message = await manager.call('remote_echo', 'call-cc', { text: 'machine' }, undefined, dir);
    if (message.role !== 'tool') throw new Error('expected a tool message');
    expect(message.content as string).toContain('echo:machine');
    // No token file is written for a machine-to-machine flow.
    expect(() => statSync(join(mcpAuthDir(dir), 'remote.json'))).toThrow();
    await manager.stopAll();
  });

  test('client_credentials with a missing secret fails naming the placeholder, never a value', async () => {
    const { dir, manager } = await createManager({
      remote: {
        type: 'http',
        url: 'https://example.test/mcp',
        auth: {
          method: 'client_credentials',
          clientId: '${MCP_CLIENT_ID}',
          clientSecret: '${MCP_CLIENT_SECRET}',
        },
      },
    });
    const app = makeApp(dir, manager);
    const res = await app.handle(new Request('http://localhost/mcps/remote/auth', { method: 'POST' }));
    expect(res.status).toBe(400);
    const body = (await res.json()) as any;
    expect(body.error).toContain('MCP_CLIENT_ID');
  });

  test('POST /mcps persists the auth block in mcp.json', async () => {
    const dir = tempDir();
    const manager = new MCPManager(dir);
    await manager.init();
    const app = makeApp(dir, manager);

    const res = await app.handle(
      new Request('http://localhost/mcps', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'remote',
          config: { type: 'http', url: 'https://example.test/mcp', auth: { method: 'oauth' } },
        }),
      }),
    );
    expect(res.status).toBe(201);

    const stored = JSON.parse(readFileSync(join(dir, 'mcp.json'), 'utf8')).mcpServers;
    expect(stored.remote.auth).toEqual({ method: 'oauth' });
  });

  test('regression: an entry without an auth block still builds a transport with no auth provider', async () => {
    const cfg = normalizeMcpConfig('plain', { type: 'http', url: 'https://example.test/mcp' });
    const noSecrets = { get: async () => null };
    const result = await createMcpTransport('plain', cfg, noSecrets, resolveMcpCommand, {
      podletDir: tempDir(),
      server: { publicUrl: GATEWAY_PUBLIC_URL, port: GATEWAY_PORT },
    });
    expect((result.transport as any)._authProvider).toBeUndefined();
  });

  test('an oauth entry hands the transport the provider held by the manager', async () => {
    const { dir, manager } = await createManager({
      remote: { type: 'http', url: 'https://example.test/mcp', auth: { method: 'oauth' } },
    });
    const provider = await manager.oauthProvider('remote');
    expect(provider).toBeInstanceOf(PodletOAuthProvider);
    expect((provider as PodletOAuthProvider).storagePath).toBe(
      join(dir, 'mcp-auth', 'remote.json'),
    );

    const cfg = normalizeMcpConfig('remote', {
      type: 'http',
      url: 'https://example.test/mcp',
      auth: { method: 'oauth' },
    });
    const noSecrets = { get: async () => null };
    const result = await createMcpTransport('remote', cfg, noSecrets, resolveMcpCommand, {
      podletDir: dir,
      server: { publicUrl: GATEWAY_PUBLIC_URL, port: GATEWAY_PORT },
    });
    expect((result.transport as any)._authProvider).toBe(provider);
  });
});
