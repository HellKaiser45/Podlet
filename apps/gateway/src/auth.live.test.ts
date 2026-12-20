import { describe, expect, test, beforeAll, afterAll } from 'bun:test';
import { Elysia } from 'elysia';
import { hostname } from 'node:os';
import { createAuthGuard } from './auth';
import { getNetworkInfo } from '@podlet/config';

/**
 * Live integration test: a real `.listen()`ed server, exactly as
 * `createServer` does. `.listen()` is what assigns `app.server`, which is the
 * only way `ctx.server.requestIP` resolves — so this is the only harness that
 * exercises the loopback branch honestly. Requests to the machine's LAN
 * address take the non-loopback branch.
 */

const TOKEN = 'a'.repeat(48);
const PORT = 3971;
const net = getNetworkInfo(PORT);
const lanBase = net.lanUrls[0]?.replace(/:\d+$/, `:${PORT}`) ?? null;

let app: ReturnType<typeof build> | null = null;

function build() {
  const guard = createAuthGuard({
    token: TOKEN,
    hostname: hostname(),
    lanIps: net.lanUrls,
  });
  return new Elysia()
    .use(new Elysia().onRequest((ctx: any) => guard(ctx)))
    .get('/api/ping', () => ({ ok: true }))
    .get('/*', () => 'spa')
    .listen({ port: PORT, hostname: '0.0.0.0' });
}

beforeAll(() => {
  app = build();
});

afterAll(() => {
  app?.stop();
});

describe('live auth', () => {
  test('loopback peer + loopback Host, no token -> 200', async () => {
    const res = await fetch(`http://127.0.0.1:${PORT}/api/ping`);
    expect(res.status).toBe(200);
  });

  test('loopback peer + localhost Host, no token -> 200', async () => {
    const res = await fetch(`http://localhost:${PORT}/api/ping`);
    expect(res.status).toBe(200);
  });

  test('loopback peer + foreign Host -> 403', async () => {
    const res = await fetch(`http://127.0.0.1:${PORT}/api/ping`, {
      headers: { host: 'evil.com' },
    });
    expect(res.status).toBe(403);
  });

  test('LAN peer, no token -> 401', async () => {
    if (!lanBase) return;
    const res = await fetch(`${lanBase}/api/ping`);
    expect(res.status).toBe(401);
  });

  test('LAN peer, bearer token -> 200', async () => {
    if (!lanBase) return;
    const res = await fetch(`${lanBase}/api/ping`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(res.status).toBe(200);
  });

  test('LAN peer, ?pair= -> 302 + cookie, then cookie -> 200', async () => {
    if (!lanBase) return;
    const res = await fetch(`${lanBase}/?pair=${TOKEN}`, { redirect: 'manual' });
    expect(res.status).toBe(302);
    const cookie = (res.headers.get('set-cookie') ?? '').split(';')[0];
    expect(cookie).toContain('podlet_token=');
    const res2 = await fetch(`${lanBase}/api/ping`, { headers: { cookie } });
    expect(res2.status).toBe(200);
  });
});
