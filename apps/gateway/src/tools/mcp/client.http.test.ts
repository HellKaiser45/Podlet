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

type HeaderLookup = (name: string) => string | null;

type TestTool = {
  name: string;
  description: string;
  inputSchema: Tool['inputSchema'];
  handler: (
    args: Record<string, unknown>,
    header: HeaderLookup,
  ) => CallToolResult | Promise<CallToolResult>;
};

type RecordedRequest = {
  method: string;
  path: string;
  headers: Headers;
};

type TestServer = {
  url: string;
  requests: RecordedRequest[];
  stop: () => void;
};

function echoTool(name = 'echo'): TestTool {
  return {
    name,
    description: 'Echo the text argument',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
    handler: (args) => ({
      content: [{ type: 'text', text: `echo:${typeof args.text === 'string' ? args.text : ''}` }],
    }),
  };
}

function headerTool(name = 'echo_header'): TestTool {
  return {
    name,
    description: 'Echo the X-Test-Auth header',
    inputSchema: { type: 'object', properties: {} },
    handler: (_args, header) => ({
      content: [{ type: 'text', text: header('x-test-auth') ?? '<missing>' }],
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
    { name: 'podlet-test-mcp', version: '1.0.0' },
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
      return await tool.handler(
        request.params.arguments ?? {},
        headerLookupFromRecord(extra.requestInfo?.headers),
      );
    },
  );

  return server;
}

function startStreamableServer(tools: TestTool[]): TestServer {
  const requests: RecordedRequest[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const url = new URL(req.url);
      requests.push({ method: req.method, path: url.pathname, headers: new Headers(req.headers) });

      if (url.pathname !== '/mcp') {
        return new Response('Not found', { status: 404 });
      }
      // A Streamable HTTP server that does not offer a standalone GET stream:
      // the spec allows 405 here, which is what makes the SSE probe fall back.
      if (req.method === 'GET') {
        return new Response('Method not allowed', { status: 405 });
      }
      if (req.method === 'DELETE') {
        return new Response(null, { status: 200 });
      }
      if (req.method !== 'POST') {
        return new Response('Method not allowed', { status: 405 });
      }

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function handleSseMessage(
  message: Record<string, unknown>,
  tools: TestTool[],
  controller: ReadableStreamDefaultController<Uint8Array>,
  encoder: TextEncoder,
  header: HeaderLookup,
): Promise<void> {
  const id = message.id;
  const method = message.method;
  if (typeof method !== 'string') return;
  // Notifications (e.g. notifications/initialized) have no id and no response.
  if (typeof id !== 'string' && typeof id !== 'number') return;

  const params = isRecord(message.params) ? message.params : {};
  let response: Record<string, unknown>;

  try {
    if (method === 'initialize') {
      const protocolVersion =
        typeof params.protocolVersion === 'string' ? params.protocolVersion : '2025-06-18';
      response = {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'podlet-test-sse', version: '1.0.0' },
        },
      };
    } else if (method === 'tools/list') {
      response = {
        jsonrpc: '2.0',
        id,
        result: {
          tools: tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
          })),
        },
      };
    } else if (method === 'tools/call') {
      const name = typeof params.name === 'string' ? params.name : '';
      const tool = tools.find((candidate) => candidate.name === name);
      if (!tool) throw new Error(`Unknown tool: ${name}`);
      const args = isRecord(params.arguments) ? params.arguments : {};
      response = { jsonrpc: '2.0', id, result: await tool.handler(args, header) };
    } else if (method === 'ping') {
      response = { jsonrpc: '2.0', id, result: {} };
    } else {
      response = {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      };
    }
  } catch (err) {
    response = {
      jsonrpc: '2.0',
      id,
      error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
    };
  }

  controller.enqueue(encoder.encode(`event: message\ndata: ${JSON.stringify(response)}\n\n`));
}

function startSseServer(tools: TestTool[]): TestServer {
  const requests: RecordedRequest[] = [];
  const streams = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
  const encoder = new TextEncoder();

  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const url = new URL(req.url);
      requests.push({ method: req.method, path: url.pathname, headers: new Headers(req.headers) });

      if (req.method === 'GET' && url.pathname === '/sse') {
        const sessionId = crypto.randomUUID();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            streams.set(sessionId, controller);
            controller.enqueue(
              encoder.encode(`event: endpoint\ndata: /messages?sessionId=${sessionId}\n\n`),
            );
          },
          cancel() {
            streams.delete(sessionId);
          },
        });
        return new Response(stream, {
          headers: {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
          },
        });
      }

      if (req.method === 'POST' && url.pathname === '/messages') {
        const sessionId = url.searchParams.get('sessionId') ?? '';
        const controller = streams.get(sessionId);
        if (!controller) {
          return new Response('Session not found', { status: 404 });
        }

        let parsed: unknown;
        try {
          parsed = await req.json();
        } catch {
          return new Response('Invalid JSON', { status: 400 });
        }
        if (!isRecord(parsed)) {
          return new Response('Invalid message', { status: 400 });
        }

        await handleSseMessage(parsed, tools, controller, encoder, (name) =>
          req.headers.get(name),
        );
        return new Response(null, { status: 202 });
      }

      // Any POST to /sse (the Streamable HTTP probe) lands here and gets 404.
      return new Response('Not found', { status: 404 });
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}/sse`,
    requests,
    stop: () => {
      server.stop(true);
    },
  };
}

async function createManager(
  servers: Record<string, unknown>,
): Promise<{ dir: string; manager: MCPManager }> {
  const dir = mkdtempSync(join(tmpdir(), 'podlet-mcp-http-'));
  writeFileSync(join(dir, 'mcp.json'), JSON.stringify({ mcpServers: servers }));
  const manager = new MCPManager(dir);
  await manager.init();
  return { dir, manager };
}

async function startError(manager: MCPManager, mcpId: string): Promise<string> {
  try {
    await manager.startserver(mcpId);
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  throw new Error('expected startserver to fail');
}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} did not resolve within ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function cleanup(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

describe('MCPManager remote transports (real local servers)', () => {
  test('Streamable HTTP: startserver, prefixed tool discovery, call and stop', async () => {
    const server = startStreamableServer([echoTool()]);
    const { dir, manager } = await createManager({
      remote: { type: 'http', url: server.url },
    });
    try {
      await manager.startserver('remote');
      expect(manager.runningInstances['remote']?.kind).toBe('http');

      const toolNames = manager
        .getTools(['remote'])
        .map((tool) => (tool.type === 'function' ? tool.function.name : ''));
      expect(toolNames).toContain('remote_echo');

      const message = await manager.call('remote_echo', 'call-1', { text: 'hello' }, undefined, dir);
      expect(message.role).toBe('tool');
      // `LiteLLMMessage` is a union, so `role` needs narrowing before `tool_call_id` is readable.
      if (message.role !== 'tool') throw new Error('expected a tool message');
      expect(message.tool_call_id).toBe('call-1');
      expect(message.content as string).toContain('echo:hello');

      await manager.stop('remote');
      expect(manager.runningInstances['remote']).toBeUndefined();
    } finally {
      await manager.stopAll();
      server.stop();
      cleanup(dir);
    }
  });

  test('bare { url } defaults to sse but the probe lands on Streamable HTTP', async () => {
    const server = startStreamableServer([echoTool()]);
    const { dir, manager } = await createManager({
      modern: { url: server.url },
    });
    try {
      await manager.startserver('modern');
      expect(manager.runningInstances['modern']?.kind).toBe('http');
      expect(server.requests.some((request) => request.method === 'GET')).toBe(true);
    } finally {
      await manager.stopAll();
      server.stop();
      cleanup(dir);
    }
  });

  test('explicit { type: "sse" } against a Streamable HTTP server probes and lands on http', async () => {
    const server = startStreamableServer([echoTool()]);
    const { dir, manager } = await createManager({
      modern: { type: 'sse', url: server.url },
    });
    try {
      await manager.startserver('modern');
      expect(manager.runningInstances['modern']?.kind).toBe('http');
      expect(server.requests.some((request) => request.method === 'GET')).toBe(true);
    } finally {
      await manager.stopAll();
      server.stop();
      cleanup(dir);
    }
  });

  test('explicit { type: "http" } against an SSE-only server probes and lands on sse', async () => {
    const server = startSseServer([echoTool()]);
    const { dir, manager } = await createManager({
      legacy: { type: 'http', url: server.url },
    });
    try {
      await manager.startserver('legacy');
      expect(manager.runningInstances['legacy']?.kind).toBe('sse');

      const toolNames = manager
        .getTools(['legacy'])
        .map((tool) => (tool.type === 'function' ? tool.function.name : ''));
      expect(toolNames).toContain('legacy_echo');

      expect(
        server.requests.some((r) => r.method === 'POST' && r.path === '/sse'),
      ).toBe(true);

      const message = await manager.call(
        'legacy_echo',
        'call-4',
        { text: 'over-sse' },
        undefined,
        dir,
      );
      expect(message.content as string).toContain('echo:over-sse');
    } finally {
      await manager.stopAll();
      server.stop();
      cleanup(dir);
    }
  });

  test('401 fails without probing and is not a bare stack', async () => {
    let hits = 0;
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch() {
        hits++;
        return new Response('Unauthorized', { status: 401 });
      },
    });
    const url = `http://127.0.0.1:${server.port}/mcp`;
    const { dir, manager } = await createManager({ locked: { url } });
    try {
      const message = await startError(manager, 'locked');
      expect(hits).toBe(1);
      expect(Object.keys(manager.runningInstances)).toEqual([]);
      expect(message).not.toMatch(/\n\s+at\s/);
      expect(message).toContain(new URL(url).host);
      expect(message).toContain('MCP server "locked" at');
    } finally {
      await manager.stopAll();
      server.stop(true);
      cleanup(dir);
    }
  });

  test('500 fails without probing and is not a bare stack', async () => {
    let hits = 0;
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch() {
        hits++;
        return new Response('Internal Server Error', { status: 500 });
      },
    });
    const url = `http://127.0.0.1:${server.port}/mcp`;
    const { dir, manager } = await createManager({ broken: { url } });
    try {
      const message = await startError(manager, 'broken');
      expect(hits).toBe(1);
      expect(Object.keys(manager.runningInstances)).toEqual([]);
      expect(message).not.toMatch(/\n\s+at\s/);
      expect(message).toContain(new URL(url).host);
      expect(message).toContain('MCP server "broken" at');
    } finally {
      await manager.stopAll();
      server.stop(true);
      cleanup(dir);
    }
  });

  test('headers arrive on the Streamable HTTP POST', async () => {
    const server = startStreamableServer([headerTool()]);
    const { dir, manager } = await createManager({
      authed: { type: 'http', url: server.url, headers: { 'X-Test-Auth': 'secret-token' } },
    });
    try {
      await manager.startserver('authed');
      const message = await manager.call(
        'authed_echo_header',
        'call-header-http',
        {},
        undefined,
        dir,
      );
      expect(message.content as string).toContain('secret-token');
      expect(
        server.requests.some(
          (request) =>
            request.method === 'POST' && request.headers.get('x-test-auth') === 'secret-token',
        ),
      ).toBe(true);
    } finally {
      await manager.stopAll();
      server.stop();
      cleanup(dir);
    }
  });

  test('headers arrive on the SSE stream GET and POST', async () => {
    const server = startSseServer([headerTool()]);
    const { dir, manager } = await createManager({
      legacy: { type: 'sse', url: server.url, headers: { 'X-Test-Auth': 'secret-token' } },
    });
    try {
      await manager.startserver('legacy');
      const message = await manager.call(
        'legacy_echo_header',
        'call-header-sse',
        {},
        undefined,
        dir,
      );
      expect(message.content as string).toContain('secret-token');

      const streamGet = server.requests.find(
        (request) => request.method === 'GET' && request.path === '/sse',
      );
      expect(streamGet?.headers.get('x-test-auth')).toBe('secret-token');
      expect(streamGet?.headers.get('accept')).toContain('text/event-stream');

      const post = server.requests.find(
        (request) => request.method === 'POST' && request.path === '/messages',
      );
      expect(post?.headers.get('x-test-auth')).toBe('secret-token');
    } finally {
      await manager.stopAll();
      server.stop();
      cleanup(dir);
    }
  });

  test('stopAll resolves with a live SSE instance open', async () => {
    const server = startSseServer([echoTool()]);
    const { dir, manager } = await createManager({
      live: { type: 'sse', url: server.url },
    });
    try {
      await manager.startserver('live');
      expect(manager.runningInstances['live']?.kind).toBe('sse');
      expect(
        server.requests.some((request) => request.method === 'GET' && request.path === '/sse'),
      ).toBe(true);

      await withTimeout(manager.stopAll(), 1000, 'stopAll');
      expect(manager.runningInstances).toEqual({});
    } finally {
      server.stop();
      cleanup(dir);
    }
  });
});
