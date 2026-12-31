import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import MCPManager from './client';
import { MAX_LIST_PAGES } from './resources';

/**
 * A hand-rolled Streamable HTTP + JSON-RPC server. Unlike the SDK's in-process
 * server, this one answers with plain JSON bodies, which is what makes it
 * possible to count the exact JSON-RPC methods a connect sends, to answer one
 * method with an HTTP 500 and to hand out a `nextCursor` — none of which the
 * SDK's request-handler plumbing lets a test express directly.
 */

type JsonRpcRequest = {
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
};

type ListedResource = {
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
  /** SDK fields the gateway must never copy onto the instance. */
  size?: number;
  title?: string;
  annotations?: Record<string, unknown>;
  icons?: Array<{ src: string }>;
  _meta?: Record<string, unknown>;
};

type ListedTemplate = {
  uriTemplate: string;
  name: string;
  description?: string;
  mimeType?: string;
  /** Dropped, like the resource extras above. */
  title?: string;
  _meta?: Record<string, unknown>;
};

type ListedPrompt = {
  name: string;
  description?: string;
  arguments?: Array<{ name: string; description?: string; required?: boolean }>;
  /** Dropped. */
  title?: string;
  _meta?: Record<string, unknown>;
};

type ResourcePage = { resources: ListedResource[]; nextCursor?: string };

type ServerOptions = {
  /** Advertised in the `initialize` result; an absent map is `{}` (tools-only). */
  capabilities?: Record<string, unknown>;
  tools?: Array<{ name: string; description?: string; inputSchema: Record<string, unknown> }>;
  /** Pages of `resources/list`; a page's `nextCursor` is the index of the next one. */
  resourcePages?: ResourcePage[];
  resourceTemplates?: ListedTemplate[];
  prompts?: ListedPrompt[];
  /** Answers these JSON-RPC methods with an HTTP status instead of a result. */
  failWith?: Record<string, number>;
  /** Answers these JSON-RPC methods with a JSON-RPC "method not found" error. */
  methodNotFound?: string[];
};

type TestServer = {
  url: string;
  /** JSON-RPC methods that reached the server, in arrival order. */
  methods: string[];
  stop: () => void;
};

const EMPTY_TOOL_SCHEMA = { type: 'object', properties: {} };

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function startServer(opts: ServerOptions = {}): TestServer {
  const methods: string[] = [];

  const respond = (method: string, params: Record<string, unknown>): unknown | undefined => {
    switch (method) {
      case 'initialize':
        return {
          protocolVersion:
            typeof params.protocolVersion === 'string' ? params.protocolVersion : '2025-06-18',
          capabilities: opts.capabilities ?? {},
          serverInfo: { name: 'podlet-test-resources', version: '1.0.0' },
        };
      case 'tools/list':
        return { tools: opts.tools ?? [] };
      case 'tools/call':
        return { content: [{ type: 'text', text: `called:${String(params.name ?? '')}` }] };
      case 'resources/list': {
        const pages = opts.resourcePages ?? [];
        // The cursor a page hands out is the index of the page that follows it;
        // no cursor means the first page.
        const index =
          typeof params.cursor === 'string' && params.cursor !== '' ? Number(params.cursor) : 0;
        const page = pages[index];
        if (!page) return { resources: [] };
        return page.nextCursor === undefined
          ? { resources: page.resources }
          : { resources: page.resources, nextCursor: page.nextCursor };
      }
      case 'resources/templates/list':
        return { resourceTemplates: opts.resourceTemplates ?? [] };
      case 'prompts/list':
        return { prompts: opts.prompts ?? [] };
      case 'ping':
        return {};
      default:
        return undefined;
    }
  };

  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname !== '/mcp') return new Response('Not found', { status: 404 });
      // No standalone GET stream, which the spec allows and which keeps the
      // client from opening one.
      if (req.method === 'GET') return new Response('Method not allowed', { status: 405 });
      if (req.method === 'DELETE') return new Response(null, { status: 200 });
      if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });

      const message = (await req.json()) as JsonRpcRequest;
      const method = typeof message.method === 'string' ? message.method : '';
      methods.push(method);

      // A notification carries no id and expects no body.
      if (message.id === undefined) return new Response(null, { status: 202 });

      const failure = opts.failWith?.[method];
      if (failure !== undefined) return new Response('server error', { status: failure });

      if (opts.methodNotFound?.includes(method)) {
        return json({
          jsonrpc: '2.0',
          id: message.id,
          error: { code: -32601, message: `Method not found: ${method}` },
        });
      }

      const result = respond(method, message.params ?? {});
      if (result === undefined) {
        return json({
          jsonrpc: '2.0',
          id: message.id,
          error: { code: -32601, message: `Method not found: ${method}` },
        });
      }
      return json({ jsonrpc: '2.0', id: message.id, result });
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}/mcp`,
    methods,
    stop: () => {
      server.stop(true);
    },
  };
}

async function createManager(
  servers: Record<string, unknown>,
): Promise<{ dir: string; manager: MCPManager }> {
  const dir = mkdtempSync(join(tmpdir(), 'podlet-mcp-resources-'));
  writeFileSync(join(dir, 'mcp.json'), JSON.stringify({ mcpServers: servers }));
  const manager = new MCPManager(dir);
  await manager.init();
  return { dir, manager };
}

function cleanup(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

/** Every JSON-RPC method that belongs to the resource / prompt surfaces. */
function nonToolRpcs(methods: string[]): string[] {
  return methods.filter((method) => method.startsWith('resources/') || method.startsWith('prompts/'));
}

function toolNames(manager: MCPManager, mcpId: string): string[] {
  return manager
    .getTools([mcpId])
    .map((tool) => (tool.type === 'function' ? tool.function.name : ''));
}

const NOTE_RESOURCE: ListedResource = {
  uri: 'file:///notes/a.txt',
  name: 'A notes',
  description: 'first note',
  mimeType: 'text/plain',
  // Everything below is SDK chrome the instance must not carry.
  size: 128,
  title: 'Notes A',
  annotations: { audience: ['user'], priority: 0.5 },
  icons: [{ src: 'https://example.test/icon.png' }],
  _meta: { opaque: true },
};

const NOTE_TEMPLATE: ListedTemplate = {
  uriTemplate: 'file:///notes/{id}.txt',
  name: 'Note by id',
  description: 'one note',
  mimeType: 'text/plain',
  title: 'Note',
  _meta: { opaque: true },
};

const SUMMARIZE_PROMPT: ListedPrompt = {
  name: 'summarize',
  description: 'Summarize a note',
  arguments: [{ name: 'uri', description: 'the note URI', required: true }],
  title: 'Summarize',
  _meta: { opaque: true },
};

describe('resources and prompts discovery at connect', () => {
  test('a server advertising resources and prompts populates all three slices, stripped to plain fields', async () => {
    const server = startServer({
      capabilities: { tools: {}, resources: {}, prompts: {} },
      tools: [{ name: 'echo', description: 'Echo', inputSchema: EMPTY_TOOL_SCHEMA }],
      resourcePages: [{ resources: [NOTE_RESOURCE] }],
      resourceTemplates: [NOTE_TEMPLATE],
      prompts: [SUMMARIZE_PROMPT],
    });
    const { dir, manager } = await createManager({ srv: { type: 'http', url: server.url } });
    try {
      await manager.startserver('srv');

      const instance = manager.runningInstances['srv'];
      expect(instance?.resources).toEqual([
        {
          uri: 'file:///notes/a.txt',
          name: 'A notes',
          description: 'first note',
          mimeType: 'text/plain',
        },
      ]);
      expect(instance?.resourceTemplates).toEqual([
        {
          uriTemplate: 'file:///notes/{id}.txt',
          name: 'Note by id',
          description: 'one note',
          mimeType: 'text/plain',
        },
      ]);
      expect(instance?.prompts).toEqual([
        {
          name: 'summarize',
          description: 'Summarize a note',
          arguments: [{ name: 'uri', description: 'the note URI', required: true }],
        },
      ]);

      // No opaque SDK field survived the projection.
      const resource = instance?.resources?.[0] as unknown as Record<string, unknown>;
      expect(Object.keys(resource).sort()).toEqual(['description', 'mimeType', 'name', 'uri']);
      expect(resource._meta).toBeUndefined();
      expect(resource.size).toBeUndefined();

      // The tools are untouched by the discovery.
      expect(toolNames(manager, 'srv')).toEqual(['srv_echo']);
    } finally {
      await manager.stopAll();
      server.stop();
      cleanup(dir);
    }
  });

  test('a tools-only server issues zero resource or prompt requests and carries empty slices', async () => {
    const server = startServer({
      capabilities: { tools: {} },
      tools: [{ name: 'echo', description: 'Echo', inputSchema: EMPTY_TOOL_SCHEMA }],
      // Advertised nowhere, but answering anyway: only the capability gate keeps
      // these from being asked for.
      resourcePages: [{ resources: [NOTE_RESOURCE] }],
      resourceTemplates: [NOTE_TEMPLATE],
      prompts: [SUMMARIZE_PROMPT],
    });
    const { dir, manager } = await createManager({ local: { type: 'http', url: server.url } });
    try {
      await manager.startserver('local');

      expect(nonToolRpcs(server.methods)).toEqual([]);
      // Exactly the tools-only protocol sequence, nothing more.
      expect(server.methods).toEqual(['initialize', 'notifications/initialized', 'tools/list']);

      const instance = manager.runningInstances['local'];
      expect(instance?.resources).toEqual([]);
      expect(instance?.resourceTemplates).toEqual([]);
      expect(instance?.prompts).toEqual([]);
      expect(toolNames(manager, 'local')).toEqual(['local_echo']);
    } finally {
      await manager.stopAll();
      server.stop();
      cleanup(dir);
    }
  });

  test('a 500 on resources/list still starts the server with its tools and an empty resources slice', async () => {
    const server = startServer({
      capabilities: { tools: {}, resources: {}, prompts: {} },
      tools: [{ name: 'echo', description: 'Echo', inputSchema: EMPTY_TOOL_SCHEMA }],
      resourcePages: [{ resources: [NOTE_RESOURCE] }],
      prompts: [SUMMARIZE_PROMPT],
      failWith: { 'resources/list': 500 },
    });
    const { dir, manager } = await createManager({ broken: { type: 'http', url: server.url } });
    try {
      await expect(manager.startserver('broken')).resolves.toBeUndefined();

      const instance = manager.runningInstances['broken'];
      expect(instance).toBeDefined();
      expect(instance?.resources).toEqual([]);
      // The other surfaces are guarded on their own, so the 500 stayed contained.
      expect(instance?.prompts).toEqual([
        {
          name: 'summarize',
          description: 'Summarize a note',
          arguments: [{ name: 'uri', description: 'the note URI', required: true }],
        },
      ]);
      expect(toolNames(manager, 'broken')).toEqual(['broken_echo']);

      // The tool still works: the instance is live, not half-built.
      const message = await manager.call('broken_echo', 'call-1', {}, undefined, dir);
      expect(message.role).toBe('tool');
      expect(message.content as string).toContain('called:echo');
    } finally {
      await manager.stopAll();
      server.stop();
      cleanup(dir);
    }
  });

  test('resources/templates/list failing with method-not-found leaves only the template slice empty', async () => {
    const server = startServer({
      capabilities: { tools: {}, resources: {} },
      tools: [{ name: 'echo', description: 'Echo', inputSchema: EMPTY_TOOL_SCHEMA }],
      resourcePages: [{ resources: [NOTE_RESOURCE] }],
      methodNotFound: ['resources/templates/list'],
    });
    const { dir, manager } = await createManager({ partial: { type: 'http', url: server.url } });
    try {
      await manager.startserver('partial');

      const instance = manager.runningInstances['partial'];
      expect(instance?.resourceTemplates).toEqual([]);
      expect(instance?.resources?.map((resource) => resource.uri)).toEqual(['file:///notes/a.txt']);
      // No prompts capability, so no prompts request either.
      expect(server.methods).not.toContain('prompts/list');
      expect(toolNames(manager, 'partial')).toEqual(['partial_echo']);
    } finally {
      await manager.stopAll();
      server.stop();
      cleanup(dir);
    }
  });

  test('a paginated resources/list follows nextCursor and collects every page', async () => {
    const second: ListedResource = {
      uri: 'file:///notes/b.txt',
      name: 'B notes',
      description: 'second note',
      mimeType: 'text/plain',
    };
    const server = startServer({
      capabilities: { tools: {}, resources: {} },
      tools: [{ name: 'echo', description: 'Echo', inputSchema: EMPTY_TOOL_SCHEMA }],
      resourcePages: [{ resources: [NOTE_RESOURCE], nextCursor: '1' }, { resources: [second] }],
    });
    const { dir, manager } = await createManager({ paged: { type: 'http', url: server.url } });
    try {
      await manager.startserver('paged');

      const instance = manager.runningInstances['paged'];
      expect(instance?.resources?.map((resource) => resource.uri)).toEqual([
        'file:///notes/a.txt',
        'file:///notes/b.txt',
      ]);
      // One request per page: the cursor was followed exactly once and the
      // second page carried no cursor to follow again.
      expect(server.methods.filter((method) => method === 'resources/list')).toHaveLength(2);
    } finally {
      await manager.stopAll();
      server.stop();
      cleanup(dir);
    }
  });

  test('a server that always returns a nextCursor is walked at most MAX_LIST_PAGES times', async () => {
    const server = startServer({
      capabilities: { tools: {}, resources: {} },
      tools: [{ name: 'echo', description: 'Echo', inputSchema: EMPTY_TOOL_SCHEMA }],
      // Page 0 points back at itself, so only the page cap ends the walk.
      resourcePages: [{ resources: [NOTE_RESOURCE], nextCursor: '0' }],
    });
    const { dir, manager } = await createManager({ looping: { type: 'http', url: server.url } });
    try {
      await manager.startserver('looping');

      expect(server.methods.filter((method) => method === 'resources/list')).toHaveLength(
        MAX_LIST_PAGES,
      );
      expect(manager.runningInstances['looping']?.resources).toHaveLength(MAX_LIST_PAGES);
      expect(toolNames(manager, 'looping')).toEqual(['looping_echo']);
    } finally {
      await manager.stopAll();
      server.stop();
      cleanup(dir);
    }
  });

  test('readResource and getPrompt on an unknown id throw the readable message', async () => {
    const { dir, manager } = await createManager({});
    try {
      await expect(manager.readResource('ghost', 'file:///notes/a.txt')).rejects.toThrow(
        'MCP server "ghost" is not running',
      );
      await expect(manager.getPrompt('ghost', 'summarize')).rejects.toThrow(
        'MCP server "ghost" is not running',
      );
    } finally {
      cleanup(dir);
    }
  });
});
