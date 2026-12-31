import { describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import MCPManager, { registerToolListChangedHandler } from './client';
import type { ToolListChangedClient, ToolListChangedManager } from './client';
import type { MCPInstance } from '../../types';

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'podlet-mcp-listchanged-'));
}

type FakeServerTool = {
  name: string;
  description?: string;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
  inputSchema: Record<string, unknown>;
};

function serverTool(name: string, description?: string, annotations?: FakeServerTool['annotations']): FakeServerTool {
  return { name, description, annotations, inputSchema: { type: 'object', properties: {} } };
}

type NotificationHandler = (notification: unknown) => void | Promise<void>;

/**
 * A stand-in for a connected `Client`: it records the notification handler the
 * gateway registers and lets a test fire it by hand. No transport, no network.
 */
function fakeClient(opts: {
  capabilities?: { tools?: { listChanged?: boolean } } | undefined;
  tools?: FakeServerTool[];
  listTools?: () => Promise<{ tools: FakeServerTool[] }>;
}) {
  const handlers = new Map<unknown, NotificationHandler>();
  const state = { listCalls: 0, closed: 0 };

  const client = {
    setNotificationHandler: (schema: unknown, handler: NotificationHandler) => {
      handlers.set(schema, handler);
    },
    removeNotificationHandler: (method: string) => {
      handlers.delete(method);
    },
    getServerCapabilities: () => opts.capabilities,
    close: async () => {
      state.closed++;
    },
    listTools: async () => {
      state.listCalls++;
      if (opts.listTools) return opts.listTools();
      return { tools: opts.tools ?? [] };
    },
  };

  return {
    client: client as unknown as ToolListChangedClient,
    handlers,
    state,
    /** Fire every registered handler, in registration order. */
    async notify(): Promise<void> {
      for (const handler of handlers.values()) {
        await handler({ method: 'notifications/tools/list_changed' });
      }
    },
  };
}

let idCounter = 0;
/** A server id unique to one test, so the per-id refresh guard never leaks across tests. */
function uniqueId(label: string): string {
  idCounter++;
  return `${label}-${idCounter}`;
}

/** Registers a fake client's handler against a manager that holds one instance. */
function withInstance(
  mcpId: string,
  fake: ReturnType<typeof fakeClient>,
  initialTools: Array<{ name: string }>,
): { manager: MCPManager; instance: MCPInstance } {
  const manager = new MCPManager(tempDir());
  const instance = {
    client: fake.client as unknown as MCPInstance['client'],
    tools: initialTools.map((t) => ({
      type: 'function' as const,
      function: { name: t.name, description: 'before', parameters: {} },
    })),
    kind: 'http' as const,
    url: 'https://example.test/mcp',
  } as unknown as MCPInstance;
  manager.runningInstances[mcpId] = instance;
  registerToolListChangedHandler(mcpId, fake.client, manager as unknown as ToolListChangedManager);
  return { manager, instance };
}

function toolNames(instance: MCPInstance): string[] {
  return instance.tools.map((t) => (t.type === 'function' ? t.function.name : ''));
}

describe('notifications/tools/list_changed refresh', () => {
  test('a server advertising tools.listChanged gets a handler and the refresh replaces its tools', async () => {
    const id = uniqueId('srv');
    const fake = fakeClient({
      capabilities: { tools: { listChanged: true } },
      tools: [serverTool('alpha', 'first tool'), serverTool('beta', 'second tool')],
    });
    const { manager, instance } = withInstance(id, fake, [{ name: `${id}_stale` }]);

    expect(fake.handlers.size).toBe(1);
    expect(toolNames(instance)).toEqual([`${id}_stale`]);

    await fake.notify();

    // The freshly listed tools, prefixed with the server id.
    expect(toolNames(instance)).toEqual([`${id}_alpha`, `${id}_beta`]);
    expect(instance.tools).toHaveLength(2);
    expect(manager.getTools([id])).toEqual(instance.tools);
    expect(fake.state.listCalls).toBe(1);
  });

  test('the hint suffix the initial listing applies is applied on refresh too', async () => {
    const id = uniqueId('hint');
    const fake = fakeClient({
      capabilities: { tools: { listChanged: true } },
      tools: [serverTool('reader', 'read a file', { readOnlyHint: true, destructiveHint: true })],
    });
    const { instance } = withInstance(id, fake, [{ name: `${id}_stale` }]);

    await fake.notify();

    const entry = instance.tools[0];
    expect(entry.type).toBe('function');
    if (entry.type !== 'function') throw new Error('expected a function tool');
    expect(entry.function.name).toBe(`${id}_reader`);
    expect(entry.function.description).toBe('read a file [read-only, destructive]');
  });

  test('a server WITHOUT tools.listChanged gets no handler registered', () => {
    const cases = [
      { capabilities: undefined },
      { capabilities: {} },
      { capabilities: { tools: {} } },
      { capabilities: { tools: { listChanged: false } } },
    ];

    for (const [i, caps] of cases.entries()) {
      const fake = fakeClient({ capabilities: caps.capabilities, tools: [serverTool('alpha')] });
      const registered = registerToolListChangedHandler(
        uniqueId(`nocap${i}`),
        fake.client,
        new MCPManager(tempDir()) as unknown as ToolListChangedManager,
      );
      expect(registered).toBe(false);
      expect(fake.handlers.size).toBe(0);
    }
  });

  test('invoking the handler after stop() does nothing and throws nothing', async () => {
    const id = uniqueId('stopped');
    const fake = fakeClient({
      capabilities: { tools: { listChanged: true } },
      tools: [serverTool('alpha'), serverTool('beta')],
    });
    const { manager, instance } = withInstance(id, fake, [{ name: `${id}_stale` }]);

    const toolsBefore = instance.tools;
    await manager.stop(id);
    expect(manager.runningInstances[id]).toBeUndefined();

    await expect(fake.notify()).resolves.toBeUndefined();

    // Nothing resurrected, nothing listed, the old instance untouched.
    expect(manager.runningInstances[id]).toBeUndefined();
    expect(fake.state.listCalls).toBe(0);
    expect(instance.tools).toBe(toolsBefore);
  });

  test('a handler whose client was replaced by a reconnect does not touch the new instance', async () => {
    const id = uniqueId('replaced');
    const fake = fakeClient({
      capabilities: { tools: { listChanged: true } },
      tools: [serverTool('alpha')],
    });
    const { manager, instance } = withInstance(id, fake, [{ name: `${id}_stale` }]);

    // The server was restarted: a different client now owns the same id.
    manager.runningInstances[id] = {
      ...instance,
      client: { listTools: async () => ({ tools: [] }) } as unknown as MCPInstance['client'],
      tools: [
        { type: 'function' as const, function: { name: `${id}_replacement`, description: 'new', parameters: {} } },
      ] as unknown as MCPInstance['tools'],
    };

    await fake.notify();

    expect(toolNames(manager.runningInstances[id])).toEqual([`${id}_replacement`]);
    expect(fake.state.listCalls).toBe(0);
  });

  test('a failing listTools keeps the previous tools in place and does not throw', async () => {
    const id = uniqueId('failing');
    const fake = fakeClient({
      capabilities: { tools: { listChanged: true } },
      listTools: async () => {
        throw new Error('server blew up');
      },
    });
    const { manager, instance } = withInstance(id, fake, [{ name: `${id}_before` }]);
    const toolsBefore = instance.tools;

    await expect(fake.notify()).resolves.toBeUndefined();

    expect(instance.tools).toBe(toolsBefore);
    expect(toolNames(instance)).toEqual([`${id}_before`]);
    expect(manager.getTools([id])).toHaveLength(1);
    expect(fake.state.listCalls).toBe(1);
  });

  test('two concurrent notifications do not interleave: one refresh, one list of tools', async () => {
    const id = uniqueId('concurrent');
    let release: (() => void) | undefined;
    const fake = fakeClient({
      capabilities: { tools: { listChanged: true } },
      listTools: async () => {
        // The first listing hangs until the test lets it finish, so the second
        // notification arrives while a refresh is already in flight.
        if (fake.state.listCalls === 1) {
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          return { tools: [serverTool('alpha'), serverTool('beta')] };
        }
        return { tools: [serverTool('gamma')] };
      },
    });
    const { instance } = withInstance(id, fake, [{ name: `${id}_stale` }]);
    const handler = [...fake.handlers.values()][0];

    const first = handler({ method: 'notifications/tools/list_changed' });
    const second = handler({ method: 'notifications/tools/list_changed' });

    // Let the second invocation reach the in-flight guard before releasing.
    await Promise.resolve();
    release?.();
    await Promise.all([first, second]);

    // Exactly one server's worth: two prefixed tools, no duplicates.
    expect(toolNames(instance)).toEqual([`${id}_alpha`, `${id}_beta`]);
    expect(instance.tools).toHaveLength(2);
    expect(new Set(toolNames(instance)).size).toBe(2);
    // The second notification joined the in-flight refresh instead of listing again.
    expect(fake.state.listCalls).toBe(1);
  });

  test('a burst of sequential notifications re-lists each time, never duplicating', async () => {
    const id = uniqueId('burst');
    const fake = fakeClient({
      capabilities: { tools: { listChanged: true } },
      tools: [serverTool('alpha'), serverTool('beta')],
    });
    const { instance } = withInstance(id, fake, [{ name: `${id}_stale` }]);
    const handler = [...fake.handlers.values()][0];

    await handler({ method: 'notifications/tools/list_changed' });
    await handler({ method: 'notifications/tools/list_changed' });
    await handler({ method: 'notifications/tools/list_changed' });

    expect(toolNames(instance)).toEqual([`${id}_alpha`, `${id}_beta`]);
    expect(instance.tools).toHaveLength(2);
    expect(fake.state.listCalls).toBe(3);
  });
});
