import { describe, expect, test } from 'bun:test';
import { createAuthGuard, isLoopbackHost, isLoopbackRequest, coreHeaders } from './auth';

const TOKEN = 'a'.repeat(48);

const guard = createAuthGuard({
  token: TOKEN,
  hostname: 'podbox',
  lanIps: ['http://192.168.1.20:3000'],
  publicUrl: 'http://podlet.local:3000',
});

function ctx(
  url: string,
  opts: { ip?: string; host?: string; headers?: Record<string, string> } = {},
): any {
  const headers = new Headers(opts.headers ?? {});
  if (opts.host) headers.set('host', opts.host);
  const request = new Request(url, { headers });
  return {
    request,
    server: { requestIP: () => (opts.ip ? { address: opts.ip, port: 1234, family: 'IPv4' } : null) },
  };
}

describe('isLoopbackRequest', () => {
  test('loopback forms', () => {
    expect(isLoopbackRequest('127.0.0.1')).toBe(true);
    expect(isLoopbackRequest('127.5.5.5')).toBe(true);
    expect(isLoopbackRequest('::1')).toBe(true);
    expect(isLoopbackRequest('::ffff:127.0.0.1')).toBe(true);
    expect(isLoopbackRequest('192.168.1.20')).toBe(false);
    expect(isLoopbackRequest(undefined)).toBe(false);
  });
});

describe('isLoopbackHost', () => {
  test('loopback host forms', () => {
    expect(isLoopbackHost('localhost:3000')).toBe(true);
    expect(isLoopbackHost('app.localhost')).toBe(true);
    expect(isLoopbackHost('127.0.0.1:3000')).toBe(true);
    expect(isLoopbackHost('[::1]:3000')).toBe(true);
    expect(isLoopbackHost('evil.com')).toBe(false);
  });
});

describe('createAuthGuard', () => {
  test('loopback peer + loopback Host is allowed without a token', () => {
    expect(guard(ctx('http://localhost:3000/api/agents', { ip: '127.0.0.1', host: 'localhost:3000' }))).toBeUndefined();
  });

  test('loopback peer + foreign Host is 403 (DNS rebinding)', () => {
    const res = guard(ctx('http://evil.com/api/agents', { ip: '127.0.0.1', host: 'evil.com' }));
    expect(res).toBeInstanceOf(Response);
    expect((res as Response).status).toBe(403);
  });

  test('non-loopback peer with no token is 401', () => {
    const res = guard(ctx('http://192.168.1.20:3000/api/agents', { ip: '192.168.1.30', host: '192.168.1.20:3000' }));
    expect((res as Response).status).toBe(401);
    return (res as Response).json().then((body) => expect(body).toEqual({ error: 'unauthorized' }));
  });

  test('non-loopback peer with a bad token is 401', () => {
    const res = guard(
      ctx('http://192.168.1.20:3000/api/agents', {
        ip: '192.168.1.30',
        host: '192.168.1.20:3000',
        headers: { authorization: `Bearer ${'b'.repeat(48)}` },
      }),
    );
    expect((res as Response).status).toBe(401);
  });

  test('non-loopback peer with a good token and an allowed Host is allowed', () => {
    for (const host of ['192.168.1.20:3000', 'podbox:3000', 'podbox.local:3000', 'podlet.local:3000']) {
      expect(
        guard(
          ctx(`http://${host}/api/agents`, {
            ip: '192.168.1.30',
            host,
            headers: { authorization: `Bearer ${TOKEN}` },
          }),
        ),
      ).toBeUndefined();
    }
  });

  test('non-loopback peer with a good token but a foreign Host is 403', () => {
    const res = guard(
      ctx('http://evil.com/api/agents', {
        ip: '192.168.1.30',
        host: 'evil.com',
        headers: { authorization: `Bearer ${TOKEN}` },
      }),
    );
    expect((res as Response).status).toBe(403);
  });

  test('?pair= redirects 302 and sets the cookie', () => {
    const res = guard(
      ctx(`http://192.168.1.20:3000/?pair=${TOKEN}`, {
        ip: '192.168.1.30',
        host: '192.168.1.20:3000',
      }),
    ) as Response;
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/');
    expect(res.headers.get('set-cookie')).toBe(`podlet_token=${TOKEN}; Path=/; HttpOnly; SameSite=Lax`);
  });

  test('the podlet_token cookie authenticates a non-loopback request', () => {
    expect(
      guard(
        ctx('http://192.168.1.20:3000/api/agents', {
          ip: '192.168.1.30',
          host: '192.168.1.20:3000',
          headers: { cookie: `other=1; podlet_token=${TOKEN}` },
        }),
      ),
    ).toBeUndefined();
  });
});

describe('coreHeaders', () => {
  test('carries the core secret header', () => {
    expect(coreHeaders('secret')).toEqual({ 'X-Podlet-Core-Secret': 'secret' });
  });
});
