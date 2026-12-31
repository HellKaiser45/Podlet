/// <reference types="bun" />
import { describe, test, expect, afterAll, mock } from 'bun:test';

// The store pulls in share.api, which reads window.location.origin at module
// evaluation, and @solidjs/router (through agent-builder.store), which installs
// a long-lived interval. Set up a browser-ish global and stub the router before
// importing the store — the same shape chat.store.test.ts / runs.store.test.ts use.
(globalThis as unknown as { window: unknown }).window = {
  location: { origin: 'http://test.local' },
};

mock.module('@solidjs/router', () => ({
  revalidate: () => Promise.resolve(),
}));

interface FetchCall {
  url: string;
  method: string;
  body: unknown;
}

let fetchCalls: FetchCall[] = [];
let fetchHandler: (url: string, init: RequestInit) => Response | Promise<Response>;

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

const realFetch = globalThis.fetch;

globalThis.fetch = (async (input: unknown, init: RequestInit = {}) => {
  const url = typeof input === 'string'
    ? input
    : input instanceof URL
      ? input.toString()
      : (input as Request).url;
  const method = (init.method ?? 'GET').toUpperCase();
  const raw = typeof init.body === 'string' ? init.body : null;
  let body: unknown = null;
  if (raw !== null) {
    try { body = JSON.parse(raw); } catch { body = raw; }
  }
  fetchCalls.push({ url, method, body });
  return await fetchHandler(url, init);
}) as typeof fetch;

fetchHandler = (url) => {
  throw new Error(`Unexpected fetch: ${url}`);
};

const store = await import('./resources.store');

/** Empties the store's mcp maps through the real endpoints, so each test starts clean. */
async function resetMcpState(): Promise<void> {
  fetchHandler = (url) => {
    if (url.endsWith('/api/mcps/all')) return jsonResponse({});
    if (url.endsWith('/api/mcps/running')) return jsonResponse({});
    throw new Error(`Unexpected fetch: ${url}`);
  };
  await store.loadMcps();
  await store.loadRunningMcps();
  fetchCalls = [];
}

describe('resources.store MCP configs (stdio + remote union)', () => {
  test('a remote entry from GET /all survives loadMcps() with its headers and type intact', async () => {
    const payload = {
      local: { command: 'bunx', args: ['mcp-server-fs', '/tmp'], env: { DEBUG: '1' } },
      remote: {
        url: 'https://mcp.example.com/sse',
        headers: {
          Authorization: 'Bearer ${MCP_TOKEN}',
          'X-Api-Key': '${MCP_KEY}',
        },
        type: 'http',
      },
      legacyRemote: { url: 'https://legacy.example.com/sse' },
      malformed: { args: ['nothing-to-name-me'] },
    };
    fetchHandler = (url) => {
      if (url.endsWith('/api/mcps/all')) return jsonResponse(payload);
      throw new Error(`Unexpected fetch: ${url}`);
    };

    await store.loadMcps();
    const mcps = store.mcps();

    expect(mcps.remote).toEqual({
      url: 'https://mcp.example.com/sse',
      headers: { Authorization: 'Bearer ${MCP_TOKEN}', 'X-Api-Key': '${MCP_KEY}' },
      type: 'http',
    });
    // A `${SECRET}` placeholder is carried verbatim, never resolved here.
    expect((mcps.remote as { headers?: Record<string, string> }).headers?.Authorization)
      .toBe('Bearer ${MCP_TOKEN}');
    // No `type` in the payload means no `type` in the store (the gateway's `sse` default).
    expect(mcps.legacyRemote).toEqual({ url: 'https://legacy.example.com/sse', headers: {} });
    expect('type' in (mcps.legacyRemote as object)).toBe(false);
    // stdio is unchanged.
    expect(mcps.local).toEqual({
      command: 'bunx',
      args: ['mcp-server-fs', '/tmp'],
      env: { DEBUG: '1' },
    });
    // An entry with neither `command` nor `url` is still dropped.
    expect(mcps.malformed).toBeUndefined();
  });

  test('toMcpConfig keeps the remote type only when it is exactly http or sse', () => {
    expect(store.toMcpConfig({ url: 'https://x/sse', type: 'sse' }))
      .toEqual({ url: 'https://x/sse', headers: {}, type: 'sse' });
    expect(store.toMcpConfig({ url: 'https://x/sse', type: 'streamable-http' }))
      .toEqual({ url: 'https://x/sse', headers: {} });
    expect(store.toMcpConfig({ url: 'https://x/sse', type: 'stdio' }))
      .toEqual({ url: 'https://x/sse', headers: {} });
    expect(store.toMcpConfig(null)).toBeNull();
    expect(store.toMcpConfig({ command: 42 })).toBeNull();
  });

  test('updateMcp with { url } on a stdio entry replaces the entry (no leftover command)', async () => {
    await resetMcpState();
    fetchHandler = (url, init) => {
      if (url.endsWith('/api/mcps/all')) {
        return jsonResponse({ swap: { command: 'bunx', args: ['fs'], env: {} } });
      }
      if (url.endsWith('/api/mcps/swap') && (init.method ?? '').toUpperCase() === 'PUT') {
        // No response body: the optimistic merge is what has to get this right.
        return jsonResponse({});
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };
    await store.loadMcps();
    expect(store.mcps().swap).toEqual({ command: 'bunx', args: ['fs'], env: {} });
    fetchCalls = [];

    const result = await store.updateMcp('swap', { url: 'https://remote.example.com/sse' });

    expect(result).toEqual({ ok: true });
    const put = fetchCalls.find(call => call.method === 'PUT');
    expect(put?.body).toEqual({ url: 'https://remote.example.com/sse' });

    expect(store.mcps().swap).toEqual({ url: 'https://remote.example.com/sse', headers: {} });
    // The stdio fields are gone, not carried over as leftovers.
    expect('command' in (store.mcps().swap as unknown as Record<string, unknown>)).toBe(false);
    expect('args' in (store.mcps().swap as unknown as Record<string, unknown>)).toBe(false);
  });

  test('updateMcp with { headers } on a remote entry keeps its url', async () => {
    await resetMcpState();
    fetchHandler = (url, init) => {
      if (url.endsWith('/api/mcps/all')) {
        return jsonResponse({
          remote: {
            url: 'https://remote.example.com/sse',
            headers: { Authorization: 'Bearer ${OLD}' },
            type: 'http',
          },
        });
      }
      if (url.endsWith('/api/mcps/remote') && (init.method ?? '').toUpperCase() === 'PUT') {
        return jsonResponse({});
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };
    await store.loadMcps();
    fetchCalls = [];

    const headers = { Authorization: 'Bearer ${NEW_TOKEN}' };
    const result = await store.updateMcp('remote', { headers });

    expect(result).toEqual({ ok: true });
    expect(fetchCalls.find(call => call.method === 'PUT')?.body).toEqual({ headers });
    expect(store.mcps().remote).toEqual({
      url: 'https://remote.example.com/sse',
      headers: { Authorization: 'Bearer ${NEW_TOKEN}' },
      type: 'http',
    });
  });

  test('the server response still wins over the optimistic merge', async () => {
    await resetMcpState();
    fetchHandler = (url, init) => {
      if (url.endsWith('/api/mcps/all')) {
        return jsonResponse({ remote: { url: 'https://old.example.com/sse' } });
      }
      if (url.endsWith('/api/mcps/remote') && (init.method ?? '').toUpperCase() === 'PUT') {
        return jsonResponse({ name: 'remote', url: 'https://new.example.com/mcp', type: 'http' });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };
    await store.loadMcps();

    await store.updateMcp('remote', { url: 'https://new.example.com/mcp' });

    // `{ name, ...config }` is what the route answers: `name` is not part of the config.
    expect(store.mcps().remote).toEqual({ url: 'https://new.example.com/mcp', headers: {}, type: 'http' });
  });

  test('loadRunningMcps() stores kind, url, tools and authed per server', async () => {
    await resetMcpState();
    fetchHandler = (url) => {
      if (url.endsWith('/api/mcps/running')) {
        return jsonResponse({
          local: { tools: ['local_read_file'], kind: 'stdio', authed: false },
          remote: {
            tools: ['remote_search', 'remote_fetch'],
            kind: 'http',
            url: 'https://mcp.example.com/mcp',
            authed: true,
            counts: { resources: 2, resourceTemplates: 1, prompts: 3 },
          },
          legacySse: { tools: [], kind: 'sse', url: 'https://legacy.example.com/sse', authed: false },
          oldShape: { tools: ['old_tool'], authed: 'true' },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    await store.loadRunningMcps();

    expect(store.runningMcps()).toEqual({
      // No `counts` in the payload: every count defaults to 0.
      local: {
        tools: ['local_read_file'],
        kind: 'stdio',
        authed: false,
        counts: { resources: 0, resourceTemplates: 0, prompts: 0 },
      },
      remote: {
        tools: ['remote_search', 'remote_fetch'],
        kind: 'http',
        url: 'https://mcp.example.com/mcp',
        authed: true,
        counts: { resources: 2, resourceTemplates: 1, prompts: 3 },
      },
      legacySse: {
        tools: [],
        kind: 'sse',
        url: 'https://legacy.example.com/sse',
        authed: false,
        counts: { resources: 0, resourceTemplates: 0, prompts: 0 },
      },
      // An entry without `kind` defaults to stdio instead of throwing, and an
      // `authed` that is not exactly `true` means "no OAuth token".
      oldShape: {
        tools: ['old_tool'],
        kind: 'stdio',
        authed: false,
        counts: { resources: 0, resourceTemplates: 0, prompts: 0 },
      },
    });
    expect('url' in store.runningMcps().local).toBe(false);
  });

  test('loadRunningMcps() stores authed true only when the payload says exactly true', async () => {
    await resetMcpState();
    fetchHandler = (url) => {
      if (url.endsWith('/api/mcps/running')) {
        return jsonResponse({
          oauth: { tools: [], kind: 'http', url: 'https://oauth.example.com/mcp', authed: true },
          plain: { tools: [], kind: 'http', url: 'https://plain.example.com/mcp', authed: false },
          sloppy: { tools: [], kind: 'sse', url: 'https://sloppy.example.com/sse', authed: 'true' },
          absent: { tools: [], kind: 'http', url: 'https://absent.example.com/mcp' },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    await store.loadRunningMcps();

    expect(store.runningMcps().oauth.authed).toBe(true);
    expect(store.runningMcps().plain.authed).toBe(false);
    expect(store.runningMcps().sloppy.authed).toBe(false);
    expect(store.runningMcps().absent.authed).toBe(false);
  });

  test('startMcp() carries the gateway 401 needsAuth flag to the caller', async () => {
    await resetMcpState();
    fetchHandler = (url, init) => {
      if (url.endsWith('/api/mcps/oauth/start') && (init.method ?? '').toUpperCase() === 'POST') {
        return jsonResponse(
          { error: 'MCP server "oauth" requires authorization', needsAuth: true },
          401,
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    const result = await store.startMcp('oauth');

    expect(result).toEqual({
      ok: false,
      status: 401,
      error: 'MCP server "oauth" requires authorization',
      needsAuth: true,
    });
  });

  test('startMcp() leaves needsAuth off for any other failure', async () => {
    await resetMcpState();
    fetchHandler = (url, init) => {
      if (url.endsWith('/api/mcps/broken/start') && (init.method ?? '').toUpperCase() === 'POST') {
        return jsonResponse({ error: 'boom' }, 500);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    const result = await store.startMcp('broken');

    expect(result).toEqual({ ok: false, status: 500, error: 'boom' });
  });

  test('authorizeMcp() returns the authorizeUrl to the caller without opening anything', async () => {
    await resetMcpState();
    fetchHandler = (url, init) => {
      if (url.endsWith('/api/mcps/oauth/auth') && (init.method ?? '').toUpperCase() === 'POST') {
        return jsonResponse({ authorizeUrl: 'https://auth.example.com/authorize?state=abc' });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    const result = await store.authorizeMcp('oauth');

    expect(result).toEqual({
      ok: true,
      authorizeUrl: 'https://auth.example.com/authorize?state=abc',
    });
    const post = fetchCalls.find(call => call.method === 'POST');
    expect(post?.url).toBe('http://test.local/api/mcps/oauth/auth');
  });

  test('authorizeMcp() answers { ok: true } when the gateway finished the flow itself', async () => {
    await resetMcpState();
    fetchHandler = (url, init) => {
      if (url.endsWith('/api/mcps/oauth/auth') && (init.method ?? '').toUpperCase() === 'POST') {
        return jsonResponse({ authorized: true });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    const result = await store.authorizeMcp('oauth');

    expect(result).toEqual({ ok: true });
  });

  test('authorizeMcp() surfaces a gateway failure as { ok: false, status, error }', async () => {
    await resetMcpState();
    fetchHandler = (url, init) => {
      if (url.endsWith('/api/mcps/local/auth') && (init.method ?? '').toUpperCase() === 'POST') {
        return jsonResponse(
          { error: 'MCP server "local" has no auth configuration. Add an "auth" block to use OAuth.' },
          400,
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    const result = await store.authorizeMcp('local');

    expect(result).toEqual({
      ok: false,
      status: 400,
      error: 'MCP server "local" has no auth configuration. Add an "auth" block to use OAuth.',
    });
  });

  test('createMcp sends a remote config as-is', async () => {
    await resetMcpState();
    fetchHandler = (url, init) => {
      if (url.endsWith('/api/mcps') && (init.method ?? '').toUpperCase() === 'POST') {
        return jsonResponse({ name: 'remote', url: 'https://mcp.example.com/sse', headers: {}, type: 'sse' });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    const config = {
      url: 'https://mcp.example.com/sse',
      headers: { Authorization: 'Bearer ${TOKEN}' },
      type: 'sse' as const,
    };
    const result = await store.createMcp('remote', config);

    expect(result).toEqual({ ok: true });
    expect(fetchCalls.find(call => call.method === 'POST')?.body).toEqual({
      name: 'remote',
      config,
    });
    expect(store.mcps().remote).toEqual({
      url: 'https://mcp.example.com/sse',
      headers: {},
      type: 'sse',
    });
  });

  test('loadRunningMcps() parses counts with 0 defaults for a missing or partial object', async () => {
    await resetMcpState();
    fetchHandler = (url) => {
      if (url.endsWith('/api/mcps/running')) {
        return jsonResponse({
          full: {
            tools: [],
            kind: 'http',
            url: 'https://full.example.com/mcp',
            authed: false,
            counts: { resources: 3, resourceTemplates: 1, prompts: 2 },
          },
          partial: {
            tools: [],
            kind: 'http',
            url: 'https://partial.example.com/mcp',
            authed: false,
            counts: { resources: 4 },
          },
          junk: {
            tools: [],
            kind: 'stdio',
            authed: false,
            counts: { resources: '3', resourceTemplates: -1, prompts: null },
          },
          missing: { tools: [], kind: 'stdio', authed: false },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    await store.loadRunningMcps();

    expect(store.runningMcps().full.counts)
      .toEqual({ resources: 3, resourceTemplates: 1, prompts: 2 });
    // A partial object keeps what it has and defaults the rest.
    expect(store.runningMcps().partial.counts)
      .toEqual({ resources: 4, resourceTemplates: 0, prompts: 0 });
    // A string, a negative number and a null are not counts.
    expect(store.runningMcps().junk.counts)
      .toEqual({ resources: 0, resourceTemplates: 0, prompts: 0 });
    // No `counts` object at all.
    expect(store.runningMcps().missing.counts)
      .toEqual({ resources: 0, resourceTemplates: 0, prompts: 0 });
    // The same parser, on its own.
    expect(store.toCounts(undefined)).toEqual({ resources: 0, resourceTemplates: 0, prompts: 0 });
    expect(store.toCounts({ prompts: 5 })).toEqual({ resources: 0, resourceTemplates: 0, prompts: 5 });
  });

  test('loadMcpResources() stores the three arrays of one running server under its name', async () => {
    await resetMcpState();
    const payload = {
      resources: [
        { uri: 'file:///a.txt', name: 'a', description: 'the a file', mimeType: 'text/plain' },
      ],
      resourceTemplates: [{ uriTemplate: 'file:///{path}', name: 'files' }],
      prompts: [
        { name: 'summarize', description: 'summarize text', arguments: [{ name: 'text', required: true }] },
        { name: 'translate' },
      ],
    };
    fetchHandler = (url) => {
      if (url.endsWith('/api/mcps/rich/resources')) return jsonResponse(payload);
      throw new Error(`Unexpected fetch: ${url}`);
    };

    await store.loadMcpResources('rich');

    expect(fetchCalls.at(-1)?.url).toBe('http://test.local/api/mcps/rich/resources');
    expect(store.mcpResources().rich).toEqual(payload);
  });

  test('loadMcpResources() leaves the previous entry in place when the request fails', async () => {
    await resetMcpState();
    const payload = {
      resources: [{ uri: 'file:///a.txt', name: 'a' }],
      resourceTemplates: [],
      prompts: [],
    };
    fetchHandler = (url) => {
      if (url.endsWith('/api/mcps/rich/resources')) return jsonResponse(payload);
      throw new Error(`Unexpected fetch: ${url}`);
    };
    await store.loadMcpResources('rich');
    expect(store.mcpResources().rich).toEqual(payload);

    // The gateway answers 404 `{ error: 'MCP not running' }` for a server that
    // is no longer running: the last known answer stays put.
    fetchHandler = (url) => {
      if (url.endsWith('/api/mcps/rich/resources')) {
        return jsonResponse({ error: 'MCP not running' }, 404);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };
    await store.loadMcpResources('rich');

    expect(store.mcpResources().rich).toEqual(payload);
  });

  test('toMcpResources() drops malformed items and defaults the three arrays', () => {
    expect(store.toMcpResources(null))
      .toEqual({ resources: [], resourceTemplates: [], prompts: [] });
    expect(store.toMcpResources({ resources: 'nope', prompts: [{ description: 'no name' }] }))
      .toEqual({ resources: [], resourceTemplates: [], prompts: [] });
    expect(store.toMcpResources({
      resources: [{ uri: 'file:///a.txt', name: 'a' }, { name: 'no uri' }, null],
      resourceTemplates: [{ name: 'no uriTemplate' }],
      prompts: [
        {
          name: 'p',
          arguments: [{ name: 'x', required: true }, { description: 'no name' }],
        },
      ],
    })).toEqual({
      resources: [{ uri: 'file:///a.txt', name: 'a' }],
      resourceTemplates: [],
      prompts: [{ name: 'p', arguments: [{ name: 'x', required: true }] }],
    });
  });

  test('stopMcp() drops the stored surfaces of the server that stopped', async () => {
    await resetMcpState();
    fetchHandler = (url, init) => {
      if (url.endsWith('/api/mcps/rich/resources')) {
        return jsonResponse({
          resources: [{ uri: 'file:///a.txt', name: 'a' }],
          resourceTemplates: [],
          prompts: [],
        });
      }
      if (url.endsWith('/api/mcps/rich/stop') && (init.method ?? '').toUpperCase() === 'POST') {
        return jsonResponse({ success: true });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };
    await store.loadMcpResources('rich');
    expect(store.mcpResources().rich).toBeDefined();

    const result = await store.stopMcp('rich');

    expect(result).toEqual({ ok: true });
    expect('rich' in store.mcpResources()).toBe(false);
  });
});

afterAll(() => {
  globalThis.fetch = realFetch;
});
