import { describe, expect, test, beforeAll, afterAll } from 'bun:test';
import { Elysia } from 'elysia';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { hostname } from 'node:os';
import { getNetworkInfo, loadOrCreateSecrets } from '@podlet/config';
import networkRoutes from './api-routes/network-routes';
import { createAuthGuard } from './auth';
import type AppContainer from './runtime';

/**
 * Live harness: `.listen()` is what populates `ctx.server`, so only a listened
 * server can tell a loopback peer from a LAN one. Mirrors auth.live.test.ts.
 */

const PORT = 3973;
const net = getNetworkInfo(PORT);
const lanBase = net.lanUrls[0]?.replace(/:\d+$/, `:${PORT}`) ?? null;

const tmpRoot = await mkdtemp(join(import.meta.dir, '.network-routes-test-'));

const container = {
  initConfig: { podletDir: tmpRoot, port: PORT, https: false },
} as unknown as AppContainer;

let app: ReturnType<typeof build> | null = null;
let token = '';

function build(token: string) {
  return new Elysia()
    .use(new Elysia().onRequest((ctx: any) => createAuthGuard({
      token,
      hostname: hostname(),
      lanIps: net.lanUrls,
    })(ctx)))
    .use(new Elysia({ prefix: '/api' }).use(networkRoutes(container)))
    .listen({ port: PORT, hostname: '0.0.0.0' });
}

beforeAll(async () => {
  token = (await loadOrCreateSecrets(tmpRoot)).token;
  app = build(token);
});

afterAll(async () => {
  app?.stop();
  await rm(tmpRoot, { recursive: true, force: true });
});

describe('GET /api/network', () => {
  test('loopback peer gets the payload with a non-empty pairingUrl', async () => {
    const res = await fetch(`http://127.0.0.1:${PORT}/api/network`);
    expect(res.status).toBe(200);
    const body = await res.json() as {
      lanUrls: string[];
      publicUrl: string;
      pairingUrl: string;
      httpsUrl: string | null;
      httpsPairingUrl: string | null;
    };
    expect(Array.isArray(body.lanUrls)).toBe(true);
    expect(typeof body.publicUrl).toBe('string');
    expect(body.pairingUrl).toContain('?pair=');
    expect(body.pairingUrl).toContain(token);
    // https is off in this container, so both https fields are null.
    expect(body.httpsUrl).toBeNull();
    expect(body.httpsPairingUrl).toBeNull();
  });

  test('non-loopback peer gets 403 even with a valid token', async () => {
    if (!lanBase) return;
    const res = await fetch(`${lanBase}/api/network`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(403);
  });
});
