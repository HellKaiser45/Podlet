import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import mcpsRoutes from './mcps-routes';
import MCPManager from '../tools/mcp/client';
import type AppContainer from '../runtime';
import type { MCPInstance } from '../types';

let tmpDir: string;
let manager: MCPManager;

beforeEach(async () => {
  tmpDir = await mkdtemp(join(import.meta.dir, '.mcps-routes-test-'));
  manager = new MCPManager(tmpDir);
  await manager.init();
});

afterEach(async () => {
  await rm(tmpDir, { recursive: true, force: true });
});

function makeApp() {
  const container = {
    mcpManager: manager,
    agentManager: { agents: {} },
  } as unknown as AppContainer;
  return { container, app: mcpsRoutes(container) };
}

async function readStored(): Promise<Record<string, any>> {
  const raw = JSON.parse(await readFile(join(tmpDir, 'mcp.json'), 'utf8'));
  return raw.mcpServers;
}

function postConfig(app: ReturnType<typeof mcpsRoutes>, name: string, config: unknown) {
  return app.handle(
    new Request('http://localhost/mcps', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, config }),
    }),
  );
}

/**
 * A fake connected instance: enough of `MCPInstance` for the routes to read.
 * `extra` is laid over the defaults, so a test can leave the three surface
 * slices out entirely — that is the "instance carries nothing" case.
 */
function runningInstance(extra: Partial<MCPInstance> = {}): MCPInstance {
  return {
    client: {} as unknown as Client,
    tools: [],
    kind: 'http',
    url: 'https://example.test/mcp',
    ...extra,
  };
}

describe('mcps routes', () => {
  test('POST creates a remote config with no type and persists it to mcp.json', async () => {
    const { app } = makeApp();
    const res = await postConfig(app, 'remote', { url: 'https://example.test/mcp' });
    expect(res.status).toBe(201);
    const stored = await readStored();
    expect(stored.remote).toEqual({ url: 'https://example.test/mcp' });
  });

  test('POST rejects a config with both command and url with 400 and the normalizer message', async () => {
    const { app } = makeApp();
    const res = await postConfig(app, 'mixed', {
      command: 'node',
      url: 'https://example.test/mcp',
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as any;
    expect(body.error).toContain('both');
  });

  test('POST rejects type stdio with no command with 400', async () => {
    const { app } = makeApp();
    const res = await postConfig(app, 'empty', { type: 'stdio' });
    expect(res.status).toBe(400);
    const body = (await res.json()) as any;
    expect(typeof body.error).toBe('string');
  });

  test('POST rejects a file:// url with 400', async () => {
    const { app } = makeApp();
    const res = await postConfig(app, 'local', { url: 'file:///tmp/mcp' });
    expect(res.status).toBe(400);
    const body = (await res.json()) as any;
    expect(typeof body.error).toBe('string');
  });

  test('PUT switches a stdio entry to a remote one and leaves no leftover command', async () => {
    const { app } = makeApp();
    await postConfig(app, 'server', { command: 'node', args: ['srv.js'] });

    const res = await app.handle(
      new Request('http://localhost/mcps/server', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: 'https://example.test/mcp' }),
      }),
    );
    expect(res.status).toBe(200);
    const stored = await readStored();
    expect(stored.server.url).toBe('https://example.test/mcp');
    expect('command' in stored.server).toBe(false);
  });

  test('PUT on an unknown name returns 404', async () => {
    const { app } = makeApp();
    const res = await app.handle(
      new Request('http://localhost/mcps/nope', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: 'https://example.test/mcp' }),
      }),
    );
    expect(res.status).toBe(404);
  });

  test('GET /running exposes kind and url', async () => {
    const { app } = makeApp();
    await postConfig(app, 'remote', { url: 'http://127.0.0.1:1/mcp' });

    // Unreachable endpoint fails fast; no instance should remain.
    const startRes = await app.handle(
      new Request('http://localhost/mcps/remote/start', { method: 'POST' }),
    );
    expect(startRes.status).toBe(500);
    const emptyRes = await app.handle(new Request('http://localhost/mcps/running'));
    expect(await emptyRes.json()).toEqual({});

    // Inject a connected instance to assert the response shape.
    manager.runningInstances.remote = {
      client: {} as any,
      tools: [],
      kind: 'sse',
      url: 'https://example.test/mcp',
    };
    const res = await app.handle(new Request('http://localhost/mcps/running'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      remote: {
        tools: [],
        kind: 'sse',
        url: 'https://example.test/mcp',
        authed: false,
        // An instance that carries no surface arrays counts 0 for each.
        counts: { resources: 0, resourceTemplates: 0, prompts: 0 },
      },
    });
  }, 15000);

  test('GET /running counts the resources, templates and prompts of each running server', async () => {
    const { app } = makeApp();
    await postConfig(app, 'rich', { url: 'https://example.test/mcp' });
    manager.runningInstances.rich = runningInstance({
      resources: [
        { uri: 'file:///a.txt', name: 'a' },
        { uri: 'file:///b.txt', name: 'b' },
      ],
      resourceTemplates: [{ uriTemplate: 'file:///{path}', name: 'files' }],
      prompts: [
        { name: 'summarize', arguments: [{ name: 'text', required: true }] },
        { name: 'translate' },
      ],
    });

    const res = await app.handle(new Request('http://localhost/mcps/running'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<
      string,
      { tools: string[]; kind: string; url?: string; authed: boolean; counts: unknown }
    >;
    expect(body.rich.counts).toEqual({ resources: 2, resourceTemplates: 1, prompts: 2 });
    // The fields the entry always carried are untouched.
    expect(body.rich.kind).toBe('http');
    expect(body.rich.url).toBe('https://example.test/mcp');
    expect(body.rich.authed).toBe(false);
  });

  test('GET /:name/resources returns the three surfaces of a running server', async () => {
    const { app } = makeApp();
    await postConfig(app, 'rich', { url: 'https://example.test/mcp' });
    const resources = [
      { uri: 'file:///a.txt', name: 'a', description: 'the a file', mimeType: 'text/plain' },
      { uri: 'file:///b.txt', name: 'b' },
    ];
    const resourceTemplates = [
      { uriTemplate: 'file:///{path}', name: 'files', description: 'any file' },
    ];
    const prompts = [
      { name: 'summarize', description: 'summarize text', arguments: [{ name: 'text', required: true }] },
      { name: 'translate' },
    ];
    manager.runningInstances.rich = runningInstance({ resources, resourceTemplates, prompts });

    const res = await app.handle(new Request('http://localhost/mcps/rich/resources'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ resources, resourceTemplates, prompts });
  });

  test('GET /:name/resources answers three empty arrays when the instance carries none', async () => {
    const { app } = makeApp();
    await postConfig(app, 'bare', { url: 'https://example.test/mcp' });
    manager.runningInstances.bare = runningInstance();

    const res = await app.handle(new Request('http://localhost/mcps/bare/resources'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ resources: [], resourceTemplates: [], prompts: [] });
  });

  test('GET /:name/resources is 404 MCP not running for a configured but stopped server', async () => {
    const { app } = makeApp();
    await postConfig(app, 'stopped', { url: 'https://example.test/mcp' });

    const res = await app.handle(new Request('http://localhost/mcps/stopped/resources'));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'MCP not running' });
  });

  test('GET /:name/resources is 404 MCP not found for a name that is not configured', async () => {
    const { app } = makeApp();

    const res = await app.handle(new Request('http://localhost/mcps/ghost/resources'));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'MCP not found' });
  });

  test('DELETE an existing remote config twice: second is 404', async () => {
    const { app } = makeApp();
    await postConfig(app, 'remote', { url: 'https://example.test/mcp' });

    const first = await app.handle(
      new Request('http://localhost/mcps/remote', { method: 'DELETE' }),
    );
    expect(first.status).toBe(200);

    const second = await app.handle(
      new Request('http://localhost/mcps/remote', { method: 'DELETE' }),
    );
    expect(second.status).toBe(404);
  });

  test('header placeholders stay intact in GET /all and GET /:name and no resolved value leaks', async () => {
    const { app } = makeApp();
    const secretValue = 'super-secret-resolved-value';
    await writeFile(join(tmpDir, '.env'), `VENDOR_MCP_TOKEN='${secretValue}'\n`);

    await postConfig(app, 'remote', {
      url: 'https://example.test/mcp',
      headers: { Authorization: 'Bearer ${VENDOR_MCP_TOKEN}' },
    });

    const allRes = await app.handle(new Request('http://localhost/mcps/all'));
    const allText = await allRes.text();
    const all = JSON.parse(allText);
    expect(all.remote.headers.Authorization).toBe('Bearer ${VENDOR_MCP_TOKEN}');
    expect(allText).not.toContain(secretValue);

    const oneRes = await app.handle(new Request('http://localhost/mcps/remote'));
    const oneText = await oneRes.text();
    const one = JSON.parse(oneText);
    expect(one.headers.Authorization).toBe('Bearer ${VENDOR_MCP_TOKEN}');
    expect(oneText).not.toContain(secretValue);
  });

  test('POST /:name/start answers 401 with needsAuth when the SDK reports an UnauthorizedError', async () => {
    const { app } = makeApp();
    await postConfig(app, 'remote', { url: 'https://example.test/mcp' });

    // The one failure the UI can act on: the server is reachable but wants an
    // OAuth authorization before it will answer.
    manager.startserver = async (mcpId: string) => {
      throw new UnauthorizedError(`MCP server "${mcpId}" requires authorization`);
    };

    const res = await app.handle(
      new Request('http://localhost/mcps/remote/start', { method: 'POST' }),
    );
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({
      error: 'MCP server "remote" requires authorization',
      needsAuth: true,
    });
  });

  test('POST /:name/start still answers 500 with only { error } for any other failure', async () => {
    const { app } = makeApp();
    await postConfig(app, 'remote', { url: 'https://example.test/mcp' });

    manager.startserver = async () => {
      throw new Error('boom');
    };

    const res = await app.handle(
      new Request('http://localhost/mcps/remote/start', { method: 'POST' }),
    );
    expect(res.status).toBe(500);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({ error: 'boom' });
    // Only the OAuth failure carries the flag.
    expect('needsAuth' in body).toBe(false);
  });

  test('GET /config-errors returns the load-time rejection message', async () => {
    await writeFile(
      join(tmpDir, 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          broken: { url: 'ftp://example.test/mcp' },
        },
      }, null, 2),
    );
    await manager.init();

    const { app } = makeApp();
    const res = await app.handle(new Request('http://localhost/mcps/config-errors'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(typeof body.broken).toBe('string');
    expect(body.broken.length).toBeGreaterThan(0);
  });
});
