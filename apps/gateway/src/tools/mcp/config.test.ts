import { describe, test, expect } from 'bun:test';
import { McpConfigError, normalizeMcpConfig } from './config';

function captureError(name: string, raw: unknown): McpConfigError {
  try {
    normalizeMcpConfig(name, raw);
  } catch (err) {
    expect(err).toBeInstanceOf(McpConfigError);
    return err as McpConfigError;
  }
  throw new Error('expected normalizeMcpConfig to throw');
}

describe('normalizeMcpConfig', () => {
  test('stdio passthrough defaults args and env', () => {
    const result = normalizeMcpConfig('local', { command: 'uvx', args: ['foo'], env: { A: '1' } });
    expect(result).toEqual({
      kind: 'stdio',
      command: 'uvx',
      args: ['foo'],
      env: { A: '1' },
    });

    const defaults = normalizeMcpConfig('local', { command: 'uvx' });
    expect(defaults).toEqual({ kind: 'stdio', command: 'uvx', args: [], env: {} });
  });

  test('bare url infers sse and defaults headers to {}', () => {
    const result = normalizeMcpConfig('remote', { url: 'https://example.com/sse' });
    expect(result.kind).toBe('sse');
    if (result.kind !== 'stdio') {
      expect(result.url).toBeInstanceOf(URL);
      expect(result.url.href).toBe('https://example.com/sse');
      expect(result.headers).toEqual({});
    }
  });

  test('streamable-http alias resolves to http', () => {
    const result = normalizeMcpConfig('remote', {
      type: 'streamable-http',
      url: 'https://example.com/mcp',
    });
    expect(result.kind).toBe('http');
  });

  test('http alias variants resolve to http', () => {
    for (const alias of ['http', 'streamableHttp', 'streamable_http', 'STREAMABLE-HTTP']) {
      expect(normalizeMcpConfig('remote', { type: alias, url: 'https://example.com/mcp' }).kind).toBe(
        'http',
      );
    }
  });

  test('an entry with both url and command throws', () => {
    const err = captureError('both', { url: 'https://example.com', command: 'uvx' });
    expect(err.message).toContain('MCP server "both"');
    expect(err.message).toContain('both "command" and "url"');
  });

  test('a url entry declaring type stdio throws', () => {
    const err = captureError('docs', { type: 'stdio', url: 'https://example.com' });
    expect(err.message).toContain('MCP server "docs"');
    expect(err.message).toContain('"url"');
    expect(err.message).toContain('"stdio"');
  });

  test('a stdio entry declaring type http throws', () => {
    const err = captureError('docs', { type: 'http', command: 'uvx' });
    expect(err.message).toContain('MCP server "docs"');
    expect(err.message).toContain('"command"');
    expect(err.message).toContain('stdio');
  });

  test('type http without url throws', () => {
    const err = captureError('docs', { type: 'http' });
    expect(err.message).toContain('MCP server "docs"');
    expect(err.message).toContain('"url"');
  });

  test('an entry with neither command nor url throws', () => {
    const err = captureError('docs', {});
    expect(err.message).toContain('MCP server "docs"');
    expect(err.message).toContain('"command"');
    expect(err.message).toContain('"url"');
  });

  test('a non-object entry throws', () => {
    const err = captureError('docs', 'not-object');
    expect(err.message).toContain('MCP server "docs"');
  });

  test('file:// url throws naming the scheme', () => {
    const err = captureError('docs', { url: 'file:///x' });
    expect(err.message).toContain('MCP server "docs"');
    expect(err.message).toContain('file:');
  });

  test('credentials embedded in the url throw', () => {
    const err = captureError('docs', { type: 'http', url: 'https://u:p@h/mcp' });
    expect(err.message).toContain('MCP server "docs"');
    expect(err.message).toContain('credentials');
    expect(err.message).toContain('headers');
  });

  test('a header value containing a line break throws', () => {
    const err = captureError('docs', {
      url: 'https://example.com/mcp',
      headers: { 'X-Test': 'value\nX-Injected: yes' },
    });
    expect(err.message).toContain('MCP server "docs"');
    expect(err.message).toContain('"X-Test"');
    expect(err.message).toContain('line break');
  });

  test('an unknown key throws', () => {
    const err = captureError('docs', { url: 'https://example.com', header: {} });
    expect(err.message).toBe(
      'MCP server "docs" has an unknown key "header". Allowed keys: url, headers, type, auth.',
    );
  });

  test('headers absent default to {}', () => {
    const result = normalizeMcpConfig('docs', { url: 'https://example.com' });
    if (result.kind === 'stdio') throw new Error('expected remote');
    expect(result.headers).toEqual({});
  });

  test('an unknown type value lists the valid transports', () => {
    const err = captureError('docs', { type: 'websocket', url: 'https://example.com' });
    expect(err.message).toContain('MCP server "docs"');
    expect(err.message).toContain('stdio');
    expect(err.message).toContain('http');
    expect(err.message).toContain('sse');
  });

  test('an error for a bad header never echoes the header value', () => {
    const secret = 'super-secret-header-value';
    const err = captureError('docs', {
      url: 'https://example.com/mcp',
      headers: { Authorization: `${secret}\nInjected: yes` },
    });
    expect(err.message).not.toContain(secret);
  });
});

describe('normalizeMcpConfig auth block', () => {
  test('oauth is accepted and carried through with nothing else', () => {
    const result = normalizeMcpConfig('docs', {
      url: 'https://example.com/mcp',
      auth: { method: 'oauth' },
    });
    if (result.kind === 'stdio') throw new Error('expected remote');
    expect(result.auth).toEqual({ method: 'oauth' });
  });

  test('client_credentials keeps both fields verbatim (placeholders included)', () => {
    const result = normalizeMcpConfig('docs', {
      url: 'https://example.com/mcp',
      auth: {
        method: 'client_credentials',
        clientId: '${MCP_CLIENT_ID}',
        clientSecret: '${MCP_CLIENT_SECRET}',
      },
    });
    if (result.kind === 'stdio') throw new Error('expected remote');
    expect(result.auth).toEqual({
      method: 'client_credentials',
      clientId: '${MCP_CLIENT_ID}',
      clientSecret: '${MCP_CLIENT_SECRET}',
    });
  });

  test('an entry without auth carries no auth field at all', () => {
    const result = normalizeMcpConfig('docs', { url: 'https://example.com/mcp' });
    if (result.kind === 'stdio') throw new Error('expected remote');
    expect('auth' in result).toBe(false);
  });

  test('a stdio entry may not carry an auth block', () => {
    const err = captureError('local', { command: 'uvx', auth: { method: 'oauth' } });
    expect(err.message).toContain('MCP server "local"');
    expect(err.message).toContain('unknown key "auth"');
  });

  test('auth must be an object', () => {
    const err = captureError('docs', { url: 'https://example.com/mcp', auth: 'oauth' });
    expect(err.message).toContain('MCP server "docs"');
    expect(err.message).toContain('"auth"');
  });

  test('an unknown method lists the two valid ones', () => {
    const err = captureError('docs', {
      url: 'https://example.com/mcp',
      auth: { method: 'magic' },
    });
    expect(err.message).toContain('MCP server "docs"');
    expect(err.message).toContain('oauth');
    expect(err.message).toContain('client_credentials');
  });

  test('a missing method is an error too', () => {
    const err = captureError('docs', { url: 'https://example.com/mcp', auth: {} });
    expect(err.message).toContain('MCP server "docs"');
    expect(err.message).toContain('"method"');
  });

  test('oauth takes no other key', () => {
    const err = captureError('docs', {
      url: 'https://example.com/mcp',
      auth: { method: 'oauth', clientId: 'i', clientSecret: 's' },
    });
    expect(err.message).toContain('MCP server "docs"');
    expect(err.message).toContain('unknown key "auth.clientId"');
  });

  test('client_credentials requires both non-empty strings', () => {
    const missingSecret = captureError('docs', {
      url: 'https://example.com/mcp',
      auth: { method: 'client_credentials', clientId: 'id' },
    });
    expect(missingSecret.message).toContain('MCP server "docs"');
    expect(missingSecret.message).toContain('clientSecret');

    const emptyId = captureError('docs', {
      url: 'https://example.com/mcp',
      auth: { method: 'client_credentials', clientId: '   ', clientSecret: 's' },
    });
    expect(emptyId.message).toContain('clientId');

    const wrongType = captureError('docs', {
      url: 'https://example.com/mcp',
      auth: { method: 'client_credentials', clientId: 7, clientSecret: 's' },
    });
    expect(wrongType.message).toContain('clientId');
  });

  test('client_credentials rejects an unknown key inside auth', () => {
    const err = captureError('docs', {
      url: 'https://example.com/mcp',
      auth: { method: 'client_credentials', clientId: 'i', clientSecret: 's', scope: 'x' },
    });
    expect(err.message).toContain('unknown key "auth.scope"');
  });

  test('an auth error never echoes the client secret', () => {
    const secret = 'super-secret-client-value';
    const err = captureError('docs', {
      url: 'https://example.com/mcp',
      auth: { method: 'client_credentials', clientId: 'i', clientSecret: secret, scope: 'x' },
    });
    expect(err.message).not.toContain(secret);
  });
});
