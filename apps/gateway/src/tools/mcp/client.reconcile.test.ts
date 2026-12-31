import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type ServerNotification,
  type ServerRequest,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js';
import MCPManager from './client';
import type { MCPInstance } from '../../types';

/**
 * These tests run real in-process MCP servers over Streamable HTTP, the same
 * way client.http.test.ts does, because the point of reconciliation is what
 * ends up on the wire: which tool list the model sees and which connection a
 * call reaches.
 */

type HeaderLookup = (name: string) => string | null;

type TestTool = {
  name: string;
  description: string;
  inputSchema: Tool['inputSchema'];
  handler: (args: Record<string, unknown>, header: HeaderLookup) => CallToolResult;
};

type RecordedRequest = { method: string; path: string; headers: Headers };

type TestServer = {
  url: string;
  requests: RecordedRequest[];
  stop: () => void;
};

/** A server that answers every call with a fixed text, so a stale connection is visible. */
function fixedTool(name: string, text: string): TestTool {
  return {
    name,
    description: `Answer ${text}`,
    inputSchema: { type: 'object', properties: {} },
    handler: () => ({ content: [{ type: 'text', text }] }),
  };
}

/** A server that echoes one request header, so a rotated secret is visible. */
function headerTool(name: string, headerName: string): TestTool {
  return {
    name,
    description: `Echo ${headerName}`,
    inputSchema: { type: 'object', properties: {} },
    handler: (_args, header) => ({
      content: [{ type: 'text', text: header(headerName) ?? '<missing>' }],
    }),
  };
}

function headerLookupFromRecord(
  headers: Record<string, string | string[] | undefined> | undefined,
): HeaderLookup {
  return (name) => {
    const value = headers?.[name.toLowerCase()];
    if (Array.isArray(value)) return value[0] ?? null;
    return value ?? null;
  };
}

function buildSdkServer(tools: TestTool[]): Server {
  const server = new Server(
    { name: 'podlet-reconcile-mcp', version: '1.0.0' },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    })),
  }));

  server.setRequestHandler(
    CallToolRequestSchema,
    async (
      request: { params: { name: string; arguments?: Record<string, unknown> } },
      extra: RequestHandlerExtra<ServerRequest, ServerNotification>,
    ) => {
      const tool = tools.find((candidate) => candidate.name === request.params.name);
      if (!tool) throw new Error(`Unknown tool: ${request.params.name}`);
      return tool.handler(
        request.params.arguments ?? {},
        headerLookupFromRecord(extra.requestInfo?.headers),
      );
    },
  );

  return server;
}

function startStreamableServer(tools: TestTool[], options: { delayMs?: number } = {}): TestServer {
  const requests: RecordedRequest[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const url = new URL(req.url);
      requests.push({ method: req.method, path: url.pathname, headers: new Headers(req.headers) });

      // A slow server, so a config change can be made to land mid-handshake.
      if (options.delayMs) await sleep(options.delayMs);

      if (url.pathname !== '/mcp') return new Response('Not found', { status: 404 });
      if (req.method === 'GET') return new Response('Method not allowed', { status: 405 });
      if (req.method === 'DELETE') return new Response(null, { status: 200 });
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });

      const mcpServer = buildSdkServer(tools);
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

  return {
    url: `http://127.0.0.1:${server.port}/mcp`,
    requests,
    stop: () => {
      server.stop(true);
    },
  };
}

/** How long a slow test server takes to answer, so a config change can land mid-connect. */
const SLOW_SERVER_MS = 300;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Polls until `predicate` holds, so a fire-and-forget sweep can be observed. */
async function waitFor(predicate: () => boolean, label: string, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(10);
  }
  throw new Error(`${label} did not happen within ${ms}ms`);
}

async function createManager(servers: Record<string, unknown>): Promise<{
  dir: string;
  manager: MCPManager;
}> {
  const dir = mkdtempSync(join(tmpdir(), 'podlet-mcp-reconcile-'));
  writeFileSync(join(dir, 'mcp.json'), JSON.stringify({ mcpServers: servers }));
  const manager = new MCPManager(dir);
  await manager.init();
  return { dir, manager };
}

function cleanup(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

/** The tool names the model would see for one server. */
function toolNames(manager: MCPManager, mcpId: string): string[] {
  return manager
    .getTools([mcpId])
    .map((tool) => (tool.type === 'function' ? tool.function.name : ''))
    .sort();
}

async function callText(manager: MCPManager, toolName: string, dir: string): Promise<string> {
  const message = await manager.call(toolName, 'call-1', {}, undefined, dir);
  if (message.role !== 'tool') throw new Error('expected a tool message');
  return String(message.content);
}

/**
 * `updateConfig`/`deleteConfig`/`init` reconcile fire-and-forget (they answer
 * once the file is written), so a test awaits the sweep explicitly.
 */
async function settle(manager: MCPManager): Promise<void> {
  await manager.reconcileInstances();
}

describe('MCPManager reconciliation (real local servers)', () => {
  test('updateConfig pointing at another server replaces the tool list and the connection', async () => {
    const serverA = startStreamableServer([fixedTool('alpha', 'v1')]);
    const serverB = startStreamableServer([fixedTool('beta', 'v2')]);
    const { dir, manager } = await createManager({
      srv: { type: 'http', url: serverA.url },
    });
    try {
      await manager.startserver('srv');
      expect(toolNames(manager, 'srv')).toEqual(['srv_alpha']);
      expect(await callText(manager, 'srv_alpha', dir)).toContain('v1');

      await manager.updateConfig('srv', { url: serverB.url });
      await settle(manager);

      expect(toolNames(manager, 'srv')).toEqual(['srv_beta']);
      expect(await callText(manager, 'srv_beta', dir)).toContain('v2');

      // The old tool is gone from the schema AND unreachable: the model must
      // not keep calling it through the connection that was replaced.
      expect(manager.isRunning('srv_alpha')).toBe(false);
      await expect(manager.call('srv_alpha', 'call-2', {}, undefined, dir)).rejects.toThrow(
        'No running MCP instance found for tool: srv_alpha',
      );
    } finally {
      await manager.stopAll();
      serverA.stop();
      serverB.stop();
      cleanup(dir);
    }
  });

  test('deleting the config entry stops the instance and its tools', async () => {
    const server = startStreamableServer([fixedTool('alpha', 'v1')]);
    const { dir, manager } = await createManager({
      srv: { type: 'http', url: server.url },
    });
    try {
      await manager.startserver('srv');
      expect(manager.isRunning('srv_alpha')).toBe(true);

      await manager.deleteConfig('srv');
      await settle(manager);

      expect(manager.isRunning('srv_alpha')).toBe(false);
      expect(manager.runningInstances['srv']).toBeUndefined();
      expect(toolNames(manager, 'srv')).toEqual([]);
      await expect(manager.call('srv_alpha', 'call-1', {}, undefined, dir)).rejects.toThrow(
        'No running MCP instance found for tool: srv_alpha',
      );
    } finally {
      await manager.stopAll();
      server.stop();
      cleanup(dir);
    }
  });

  test('an entry removed from mcp.json stops the orphan the model could still call', async () => {
    const server = startStreamableServer([fixedTool('alpha', 'v1')]);
    const { dir, manager } = await createManager({
      kept: { type: 'http', url: server.url },
      dropped: { type: 'http', url: server.url },
    });
    try {
      await manager.startserver('kept');
      await manager.startserver('dropped');
      expect(manager.isRunning('dropped_alpha')).toBe(true);

      // Exactly what the file watcher does after mcp.json is edited by hand.
      writeFileSync(
        join(dir, 'mcp.json'),
        JSON.stringify({ mcpServers: { kept: { type: 'http', url: server.url } } }),
      );
      await manager.init();
      await settle(manager);

      expect(manager.runningInstances['dropped']).toBeUndefined();
      expect(manager.isRunning('dropped_alpha')).toBe(false);
      // ... while the entry that is still configured is left alone.
      expect(manager.isRunning('kept_alpha')).toBe(true);
      expect(manager.runningInstances['kept']).toBeDefined();
    } finally {
      await manager.stopAll();
      server.stop();
      cleanup(dir);
    }
  });

  test('an unchanged config never reconnects', async () => {
    const server = startStreamableServer([fixedTool('alpha', 'v1')]);
    const { dir, manager } = await createManager({
      srv: { type: 'http', url: server.url },
    });
    try {
      await manager.startserver('srv');
      const before: MCPInstance | undefined = manager.runningInstances['srv'];
      const requestsBefore = server.requests.length;

      // A re-read of the same file, then a sweep: the fingerprint matches, so
      // the live connection is kept rather than dialled again.
      await manager.init();
      await settle(manager);
      expect(manager.runningInstances['srv']).toBe(before);
      expect(server.requests.length).toBe(requestsBefore);

      // Pressing Start on an already-running server with the same config is
      // still a no-op...
      await manager.startserver('srv');
      expect(manager.runningInstances['srv']).toBe(before);
      expect(server.requests.length).toBe(requestsBefore);
    } finally {
      await manager.stopAll();
      server.stop();
      cleanup(dir);
    }
  });

  test('a key reorder and a transport alias are not a change', async () => {
    const server = startStreamableServer([fixedTool('alpha', 'v1')]);
    const { dir, manager } = await createManager({
      srv: { type: 'http', url: server.url },
    });
    try {
      await manager.startserver('srv');
      const before: MCPInstance | undefined = manager.runningInstances['srv'];

      // Same endpoint, written the other way round: `streamable-http` is an
      // alias of `http` (config.ts folds it) and the key order means nothing.
      manager.mcps['srv'] = { url: server.url, type: 'streamable-http' } as any;
      await settle(manager);

      expect(manager.runningInstances['srv']).toBe(before);
    } finally {
      await manager.stopAll();
      server.stop();
      cleanup(dir);
    }
  });

  test('startserver replaces a live instance whose config changed (no silent Start)', async () => {
    const serverA = startStreamableServer([fixedTool('alpha', 'v1')]);
    const serverB = startStreamableServer([fixedTool('beta', 'v2')]);
    const { dir, manager } = await createManager({
      srv: { type: 'http', url: serverA.url },
    });
    try {
      await manager.startserver('srv');
      expect(toolNames(manager, 'srv')).toEqual(['srv_alpha']);

      // The entry changed without a sweep having run yet.
      manager.mcps['srv'] = { type: 'http', url: serverB.url };

      await manager.startserver('srv');
      expect(toolNames(manager, 'srv')).toEqual(['srv_beta']);
      expect(await callText(manager, 'srv_beta', dir)).toContain('v2');
    } finally {
      await manager.stopAll();
      serverA.stop();
      serverB.stop();
      cleanup(dir);
    }
  });

  test('rotating the secret in .env reconnects even though mcp.json is byte-identical', async () => {
    const server = startStreamableServer([headerTool('whoami', 'x-test-auth')]);
    const { dir, manager } = await createManager({
      srv: { type: 'http', url: server.url, headers: { 'X-Test-Auth': '${MCP_TOKEN}' } },
    });
    try {
      writeFileSync(join(dir, '.env'), "MCP_TOKEN='first-token'\n");
      await manager.startserver('srv');
      expect(await callText(manager, 'srv_whoami', dir)).toContain('first-token');
      const before: MCPInstance | undefined = manager.runningInstances['srv'];

      const configBefore = JSON.stringify(manager.mcps['srv']);

      // Only the secret value changes; the config text is untouched.
      writeFileSync(join(dir, '.env'), "MCP_TOKEN='second-token'\n");
      await manager.init();
      await settle(manager);

      expect(JSON.stringify(manager.mcps['srv'])).toBe(configBefore);
      expect(manager.runningInstances['srv']).not.toBe(before);
      expect(await callText(manager, 'srv_whoami', dir)).toContain('second-token');
    } finally {
      await manager.stopAll();
      server.stop();
      cleanup(dir);
    }
  });

  test('a server that fails to reconnect does not block the sweep for the others', async () => {
    const server = startStreamableServer([fixedTool('alpha', 'v1')]);
    const serverB = startStreamableServer([fixedTool('beta', 'v2')]);
    const { dir, manager } = await createManager({
      broken: { type: 'http', url: server.url },
      healthy: { type: 'http', url: server.url },
    });
    try {
      await manager.startserver('broken');
      await manager.startserver('healthy');
      expect(toolNames(manager, 'healthy')).toEqual(['healthy_alpha']);

      // `broken` now points at a dead port, `healthy` at a new live server.
      manager.mcps['broken'] = { type: 'http', url: 'http://127.0.0.1:1/mcp' };
      manager.mcps['healthy'] = { type: 'http', url: serverB.url };

      const errors: string[] = [];
      const original = console.error;
      console.error = (...args: unknown[]) => {
        errors.push(args.map((a) => String(a)).join(' '));
      };
      try {
        await settle(manager);
      } finally {
        console.error = original;
      }

      expect(manager.runningInstances['broken']).toBeUndefined();
      expect(toolNames(manager, 'healthy')).toEqual(['healthy_beta']);
      expect(errors.some((line) => line.includes('broken'))).toBe(true);
    } finally {
      await manager.stopAll();
      server.stop();
      serverB.stop();
      cleanup(dir);
    }
  });

  test('a delete landing mid-connect does not resurrect the instance', async () => {
    const server = startStreamableServer([fixedTool('alpha', 'v1')], { delayMs: SLOW_SERVER_MS });
    const { dir, manager } = await createManager({
      srv: { type: 'http', url: server.url },
    });
    try {
      const starting = manager.startserver('srv');
      // Let the handshake reach the server, then delete the entry underneath it.
      await sleep(50);
      await manager.deleteConfig('srv');
      await settle(manager);

      let message = '';
      try {
        await starting;
      } catch (err) {
        message = err instanceof Error ? err.message : String(err);
      }

      expect(message).toContain('is not configured');
      expect(manager.runningInstances['srv']).toBeUndefined();
      expect(manager.isRunning('srv_alpha')).toBe(false);
    } finally {
      await manager.stopAll();
      server.stop();
      cleanup(dir);
    }
  });

  test('a config change landing mid-connect is applied, not lost', async () => {
    const serverA = startStreamableServer([fixedTool('alpha', 'v1')], {
      delayMs: SLOW_SERVER_MS,
    });
    const serverB = startStreamableServer([fixedTool('beta', 'v2')]);
    const { dir, manager } = await createManager({
      srv: { type: 'http', url: serverA.url },
    });
    try {
      const starting = manager.startserver('srv');
      // The entry is repointed while the first connect is still in flight; the
      // sweep that updateConfig starts finds nothing to do yet.
      await sleep(50);
      await manager.updateConfig('srv', { url: serverB.url });
      await starting;

      // The instance registered under the old fingerprint must not stand: its
      // own start re-ran the sweep on the config that is current now.
      await waitFor(
        () => toolNames(manager, 'srv').join(',') === 'srv_beta',
        'the mid-connect config change to be applied',
      );
      expect(await callText(manager, 'srv_beta', dir)).toContain('v2');
      expect(manager.isRunning('srv_alpha')).toBe(false);
    } finally {
      await manager.stopAll();
      serverA.stop();
      serverB.stop();
      cleanup(dir);
    }
  });
});
