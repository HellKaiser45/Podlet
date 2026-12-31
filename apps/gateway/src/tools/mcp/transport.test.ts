import { describe, expect, test } from 'bun:test';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport, SseError } from '@modelcontextprotocol/sdk/client/sse.js';
import { createMcpTransport, isWrongTransportError } from './transport';
import { resolveMcpCommand } from './client';
import { normalizeMcpConfig } from './config';

const noSecrets = { get: async () => null };

describe('createMcpTransport', () => {
  test('builds a StreamableHTTPClientTransport for an http entry', async () => {
    const cfg = normalizeMcpConfig('remote-http', { url: 'https://example.test/mcp', type: 'http' });
    const result = await createMcpTransport('remote-http', cfg, noSecrets, resolveMcpCommand);
    expect(result.transport).toBeInstanceOf(StreamableHTTPClientTransport);
    expect(result.transport.constructor.name).toBe('StreamableHTTPClientTransport');
    expect(result.kind).toBe('http');
    expect(result.url).toBe('https://example.test/mcp');
  });

  test('builds an SSEClientTransport for an sse entry (bare url default)', async () => {
    const cfg = normalizeMcpConfig('remote-sse', { url: 'https://example.test/sse' });
    const result = await createMcpTransport('remote-sse', cfg, noSecrets, resolveMcpCommand);
    expect(result.transport).toBeInstanceOf(SSEClientTransport);
    expect(result.transport.constructor.name).toBe('SSEClientTransport');
    expect(result.kind).toBe('sse');
    expect(result.url).toBe('https://example.test/sse');
  });

  test('builds a StdioClientTransport for a stdio entry', async () => {
    const cfg = normalizeMcpConfig('local', { command: 'sh', args: ['-c', 'exit 0'] });
    const result = await createMcpTransport('local', cfg, noSecrets, resolveMcpCommand);
    expect(result.transport).toBeInstanceOf(StdioClientTransport);
    expect(result.transport.constructor.name).toBe('StdioClientTransport');
    expect(result.kind).toBe('stdio');
    expect(result.url).toBeUndefined();
  });
});

describe('isWrongTransportError', () => {
  test('true for coded 400/404/405 transport errors', () => {
    expect(isWrongTransportError(new StreamableHTTPError(400, 'bad'))).toBe(true);
    expect(isWrongTransportError(new StreamableHTTPError(404, 'not found'))).toBe(true);
    expect(isWrongTransportError(new StreamableHTTPError(405, 'method not allowed'))).toBe(true);
    expect(isWrongTransportError(new SseError(404, 'not found', undefined as never))).toBe(true);
  });

  test('false for auth, server, connection and plain errors', () => {
    expect(isWrongTransportError(new StreamableHTTPError(401, 'unauthorized'))).toBe(false);
    expect(isWrongTransportError(new StreamableHTTPError(403, 'forbidden'))).toBe(false);
    expect(isWrongTransportError(new StreamableHTTPError(500, 'server error'))).toBe(false);
    expect(isWrongTransportError(new SseError(401, 'unauthorized', undefined as never))).toBe(false);
    expect(isWrongTransportError(new Error('ECONNREFUSED'))).toBe(false);
    expect(isWrongTransportError(null)).toBe(false);
    expect(isWrongTransportError(undefined)).toBe(false);
    expect(isWrongTransportError('404')).toBe(false);
  });
});
