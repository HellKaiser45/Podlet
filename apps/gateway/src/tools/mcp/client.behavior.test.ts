import { describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import MCPManager from './client';
import { McpConfigError } from './config';
import type { MCPInstance } from '../../types';

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'podlet-mcp-behavior-'));
}

type FakeTool = { name: string };

/** A minimal stand-in for an MCPInstance; never connected to anything. */
function fakeInstance(opts: {
  kind: 'stdio' | 'http' | 'sse';
  url?: string;
  tools: FakeTool[];
  callTool: (
    params: { name: string; arguments?: Record<string, unknown> },
    extra: unknown,
    options: { signal?: AbortSignal } | undefined,
  ) => Promise<unknown>;
  close?: () => Promise<void>;
}): MCPInstance {
  return {
    client: {
      callTool: opts.callTool,
      close: opts.close ?? (async () => {}),
      transport: undefined,
    },
    tools: opts.tools.map((t) => ({
      type: 'function' as const,
      function: { name: t.name, description: 'test tool', parameters: {} },
    })),
    kind: opts.kind,
    url: opts.url,
  } as unknown as MCPInstance;
}

describe('MCPManager.call path translation', () => {
  const runRoot = tempDir();

  test('remote instance: args and result text pass through byte-identical', async () => {
    const manager = new MCPManager(tempDir());
    const seen: Array<Record<string, unknown>> = [];
    const hostResult = `read ${join(runRoot, 'artifacts/a.txt')}`;

    manager.runningInstances['remote'] = fakeInstance({
      kind: 'http',
      url: 'https://example.test/mcp',
      tools: [{ name: 'remote_echo' }],
      callTool: async (params) => {
        seen.push(params.arguments ?? {});
        return { content: [{ type: 'text', text: hostResult }] };
      },
    });

    const message = await manager.call('remote_echo', 'call-1', { path: 'artifacts/a.txt' }, undefined, runRoot);

    expect(seen).toHaveLength(1);
    expect(seen[0]).toEqual({ path: 'artifacts/a.txt' });
    expect(message.role).toBe('tool');
    expect(message.content as string).toContain(hostResult);
  });

  test('stdio instance: args get the host path and the result gets artifacts/... back', async () => {
    const manager = new MCPManager(tempDir());
    const seen: Array<Record<string, unknown>> = [];
    const hostPath = join(runRoot, 'artifacts/a.txt');

    manager.runningInstances['local'] = fakeInstance({
      kind: 'stdio',
      tools: [{ name: 'local_echo' }],
      callTool: async (params) => {
        seen.push(params.arguments ?? {});
        return { content: [{ type: 'text', text: `read ${hostPath}` }] };
      },
    });

    const message = await manager.call('local_echo', 'call-2', { path: 'artifacts/a.txt' }, undefined, runRoot);

    expect(seen).toHaveLength(1);
    expect(seen[0]).toEqual({ path: hostPath });
    expect(message.content as string).toContain('read artifacts/a.txt');
    expect(message.content as string).not.toContain(runRoot);
  });

  test('the abort signal is passed through and an aborted call rejects', async () => {
    const manager = new MCPManager(tempDir());
    let seenSignal: AbortSignal | undefined;

    manager.runningInstances['remote'] = fakeInstance({
      kind: 'http',
      url: 'https://example.test/mcp',
      tools: [{ name: 'remote_slow' }],
      callTool: (_params, _extra, options) => {
        seenSignal = options?.signal;
        return new Promise((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => reject(new Error('aborted by user')));
        });
      },
    });

    const controller = new AbortController();
    const call = manager.call('remote_slow', 'call-3', {}, controller.signal, runRoot);
    setTimeout(() => controller.abort(), 0);

    await expect(call).rejects.toThrow('aborted by user');
    expect(seenSignal).toBe(controller.signal);
  });
});

describe('MCPManager.call session loss', () => {
  test('coded 404 reconnects exactly once and returns the retry result', async () => {
    const manager = new MCPManager(tempDir());
    let firstCalls = 0;
    let reconnects = 0;
    let retryCalls = 0;

    manager.runningInstances['dyn'] = fakeInstance({
      kind: 'http',
      url: 'https://example.test/mcp',
      tools: [{ name: 'dyn_ping' }],
      callTool: async () => {
        firstCalls++;
        throw new StreamableHTTPError(404, 'Session not found');
      },
    });

    manager.startserver = async (mcpId: string) => {
      reconnects++;
      manager.runningInstances[mcpId] = fakeInstance({
        kind: 'http',
        url: 'https://example.test/mcp',
        tools: [{ name: 'dyn_ping' }],
        callTool: async () => {
          retryCalls++;
          return { content: [{ type: 'text', text: 'pong' }] };
        },
      });
    };

    const message = await manager.call('dyn_ping', 'call-1', {}, undefined, tempDir());

    expect(reconnects).toBe(1);
    expect(firstCalls).toBe(1);
    expect(retryCalls).toBe(1);
    expect(message.content as string).toContain('pong');
  });

  test('a session-not-initialized message also reconnects once', async () => {
    const manager = new MCPManager(tempDir());
    let reconnects = 0;

    manager.runningInstances['sess'] = fakeInstance({
      kind: 'sse',
      url: 'https://example.test/sse',
      tools: [{ name: 'sess_ping' }],
      callTool: async () => {
        throw new Error('Bad Request: session is not initialized');
      },
    });

    manager.startserver = async (mcpId: string) => {
      reconnects++;
      manager.runningInstances[mcpId] = fakeInstance({
        kind: 'sse',
        url: 'https://example.test/sse',
        tools: [{ name: 'sess_ping' }],
        callTool: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
      });
    };

    const message = await manager.call('sess_ping', 'call-2', {}, undefined, tempDir());
    expect(reconnects).toBe(1);
    expect(message.content as string).toContain('ok');
  });

  test('a plain tool error triggers zero reconnect attempts', async () => {
    const manager = new MCPManager(tempDir());
    let reconnects = 0;

    manager.runningInstances['plain'] = fakeInstance({
      kind: 'http',
      url: 'https://example.test/mcp',
      tools: [{ name: 'plain_fail' }],
      callTool: async () => {
        throw new Error('tool blew up');
      },
    });
    manager.startserver = async () => {
      reconnects++;
    };

    await expect(manager.call('plain_fail', 'call-3', {}, undefined, tempDir())).rejects.toThrow('tool blew up');
    expect(reconnects).toBe(0);
  });

  test('a 500 transport error is not treated as session loss', async () => {
    const manager = new MCPManager(tempDir());
    let reconnects = 0;

    manager.runningInstances['srv'] = fakeInstance({
      kind: 'http',
      url: 'https://example.test/mcp',
      tools: [{ name: 'srv_fail' }],
      callTool: async () => {
        throw new StreamableHTTPError(500, 'Internal Server Error');
      },
    });
    manager.startserver = async () => {
      reconnects++;
    };

    await expect(manager.call('srv_fail', 'call-4', {}, undefined, tempDir())).rejects.toThrow();
    expect(reconnects).toBe(0);
  });
});

describe('MCPManager.startserver connect failure', () => {
  test('a closed local port leaves runningInstances empty and fails the same way twice', async () => {
    const manager = new MCPManager(tempDir());
    manager.mcps['dead'] = { url: 'http://127.0.0.1:1/mcp', type: 'http' };

    let firstMessage = '';
    try {
      await manager.startserver('dead');
      throw new Error('expected startserver to fail');
    } catch (err: any) {
      firstMessage = err.message as string;
    }

    expect(firstMessage.length).toBeGreaterThan(0);
    expect(firstMessage).not.toContain('did not answer within');
    expect(Object.keys(manager.runningInstances)).toEqual([]);

    let secondMessage = '';
    try {
      await manager.startserver('dead');
      throw new Error('expected startserver to fail');
    } catch (err: any) {
      secondMessage = err.message as string;
    }

    expect(secondMessage).toBe(firstMessage);
    expect(Object.keys(manager.runningInstances)).toEqual([]);
  });
});

describe('MCPManager config writes', () => {
  test('updateConfig switches a stdio entry to a url entry', async () => {
    const manager = new MCPManager(tempDir());
    await manager.createConfig('docs', { command: 'npx', args: ['-y', 'docs-mcp'] });

    const updated = await manager.updateConfig('docs', { url: 'https://mcp.example.com/sse' });

    expect(updated).toEqual({ url: 'https://mcp.example.com/sse' });
    expect(manager.mcps['docs']).toEqual({ url: 'https://mcp.example.com/sse' });
  });

  test('updateConfig patches a remote entry when the merged candidate is valid', async () => {
    const manager = new MCPManager(tempDir());
    await manager.createConfig('remote', { url: 'https://mcp.example.com/mcp', type: 'http' });

    const updated = await manager.updateConfig('remote', { headers: { Authorization: 'Bearer token' } });

    expect(updated).toEqual({
      url: 'https://mcp.example.com/mcp',
      type: 'http',
      headers: { Authorization: 'Bearer token' },
    });
  });

  test('updateConfig throws McpConfigError on an invalid patch and leaves the config unchanged', async () => {
    const manager = new MCPManager(tempDir());
    await manager.createConfig('docs', { command: 'npx', args: ['-y', 'docs-mcp'] });

    let thrown: unknown;
    try {
      await manager.updateConfig('docs', { url: 'ftp://mcp.example.com/sse' });
    } catch (err) {
      thrown = err;
    }

    expect(thrown).toBeInstanceOf(McpConfigError);
    expect((thrown as Error).message).toContain('cannot have both "command" and "url"');
    expect(manager.mcps['docs']).toEqual({ command: 'npx', args: ['-y', 'docs-mcp'] });
  });

  test('createConfig rejects an invalid entry with McpConfigError', async () => {
    const manager = new MCPManager(tempDir());

    let thrown: unknown;
    try {
      await manager.createConfig('bad', { url: 'not a url' });
    } catch (err) {
      thrown = err;
    }

    expect(thrown).toBeInstanceOf(McpConfigError);
    expect(manager.mcps['bad']).toBeUndefined();
  });

  test('createConfig still rejects a duplicate name before validating', async () => {
    const manager = new MCPManager(tempDir());
    await manager.createConfig('docs', { command: 'npx' });

    await expect(manager.createConfig('docs', { url: 'https://mcp.example.com/mcp' })).rejects.toThrow(
      'MCP already exists: docs',
    );
    await expect(manager.createConfig('docs', { url: 'not a url' })).rejects.toThrow('MCP already exists: docs');
  });
});
