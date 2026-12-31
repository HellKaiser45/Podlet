import { describe, test, expect } from 'bun:test';
import { headerSecretNames, resolveHeaders } from './headers';
import type { SecretsManager } from '../../system/secrets';

/** A stand-in for SecretsManager so the resolver tests need no temp dir. */
function fakeSecrets(values: Record<string, string>): Pick<SecretsManager, 'get'> & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    async get(name: string): Promise<string | null> {
      asked.push(name);
      return Object.prototype.hasOwnProperty.call(values, name) ? values[name]! : null;
    },
  };
}

describe('headerSecretNames', () => {
  test('returns unique names in first-seen order', () => {
    const names = headerSecretNames({
      Authorization: 'Bearer ${VENDOR_MCP_TOKEN}',
      'X-Trace': 'Token ${TRACE_A}:${TRACE_B}',
      'X-Again': '${VENDOR_MCP_TOKEN}',
    });
    expect(names).toEqual(['VENDOR_MCP_TOKEN', 'TRACE_A', 'TRACE_B']);
  });

  test('literal headers contribute nothing', () => {
    expect(headerSecretNames({ 'Content-Type': 'application/json' })).toEqual([]);
    expect(headerSecretNames({})).toEqual([]);
  });
});

describe('resolveHeaders', () => {
  test('literal headers pass through unchanged', async () => {
    const headers = { 'Content-Type': 'application/json', 'X-Client': 'podlet' };
    await expect(resolveHeaders(headers, fakeSecrets({}), 'crm')).resolves.toEqual(headers);
  });

  test('a single placeholder mixed with text is substituted', async () => {
    const secrets = fakeSecrets({ VENDOR_MCP_TOKEN: 'tok-123' });
    await expect(
      resolveHeaders({ Authorization: 'Bearer ${VENDOR_MCP_TOKEN}' }, secrets, 'crm'),
    ).resolves.toEqual({ Authorization: 'Bearer tok-123' });
    expect(secrets.asked).toEqual(['VENDOR_MCP_TOKEN']);
  });

  test('two placeholders in one value are both substituted', async () => {
    const secrets = fakeSecrets({ TRACE_A: 'alpha', TRACE_B: 'beta' });
    await expect(
      resolveHeaders({ 'X-Trace': 'Token ${TRACE_A}:${TRACE_B}' }, secrets, 'crm'),
    ).resolves.toEqual({ 'X-Trace': 'Token alpha:beta' });
  });

  test('a bare placeholder value resolves to the secret alone', async () => {
    const secrets = fakeSecrets({ VENDOR_MCP_TOKEN: 'tok-123' });
    await expect(resolveHeaders({ Authorization: '${VENDOR_MCP_TOKEN}' }, secrets, 'crm')).resolves.toEqual({
      Authorization: 'tok-123',
    });
  });

  test('a missing secret names the server, the header and the variable — and leaks nothing else', async () => {
    const secrets = fakeSecrets({ OTHER_SECRET: 'super-secret-value' });
    const headers = {
      Authorization: 'Bearer ${VENDOR_MCP_TOKEN}',
      'X-Other': 'static-value-here',
    };

    let message = '';
    try {
      await resolveHeaders(headers, secrets, 'crm');
    } catch (err) {
      message = (err as Error).message;
    }

    expect(message).toBe(
      'MCP server "crm" header "Authorization" needs the secret VENDOR_MCP_TOKEN, which is not set. Add it in Settings → Secrets.',
    );
    expect(message).toContain('VENDOR_MCP_TOKEN');
    expect(message).not.toContain('super-secret-value');
    expect(message).not.toContain('static-value-here');
    expect(message).not.toContain('Bearer');
  });

  test('an empty secret value is treated as unset', async () => {
    const secrets = fakeSecrets({ VENDOR_MCP_TOKEN: '   ' });
    await expect(
      resolveHeaders({ Authorization: 'Bearer ${VENDOR_MCP_TOKEN}' }, secrets, 'crm'),
    ).rejects.toThrow('MCP server "crm" header "Authorization" needs the secret VENDOR_MCP_TOKEN');
  });

  test('a lowercase placeholder is a config error, not a literal', async () => {
    const secrets = fakeSecrets({ my_token: 'tok-123' });
    await expect(
      resolveHeaders({ Authorization: 'Bearer ${my_token}' }, secrets, 'crm'),
    ).rejects.toThrow('${my_token}');
    expect(secrets.asked).toEqual([]);
  });

  test('a resolved value containing CR or LF is rejected', async () => {
    const secrets = fakeSecrets({ VENDOR_MCP_TOKEN: 'tok\r\nX-Injected: yes' });
    await expect(
      resolveHeaders({ Authorization: 'Bearer ${VENDOR_MCP_TOKEN}' }, secrets, 'crm'),
    ).rejects.toThrow(/line break/);
  });

  test('empty or absent headers resolve to an empty object', async () => {
    await expect(resolveHeaders({}, fakeSecrets({}), 'crm')).resolves.toEqual({});
    await expect(
      resolveHeaders(undefined as unknown as Record<string, string>, fakeSecrets({}), 'crm'),
    ).resolves.toEqual({});
  });

  test('the input object is not mutated', async () => {
    const secrets = fakeSecrets({ VENDOR_MCP_TOKEN: 'tok-123' });
    const headers = { Authorization: 'Bearer ${VENDOR_MCP_TOKEN}' };
    const snapshot = { ...headers };

    const result = await resolveHeaders(headers, secrets, 'crm');

    expect(headers).toEqual(snapshot);
    expect(result).not.toBe(headers);
    expect(result).toEqual({ Authorization: 'Bearer tok-123' });
  });
});
