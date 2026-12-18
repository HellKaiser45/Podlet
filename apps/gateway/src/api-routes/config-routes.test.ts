import { describe, test, expect, afterAll } from 'bun:test';
import { mkdtemp, rm, readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import configRoutes from './config-routes';
import type AppContainer from '../runtime';

const tmpRoot = await mkdtemp(join(import.meta.dir, '.config-routes-test-'));
const podletDir = join(tmpRoot, '.podlet');

function makeHarness() {
  const container = {
    initConfig: {
      podletDir,
      approvals: 'auto-all',
      vision: { enabled: true, max_images_per_call: 4 },
    },
  } as unknown as AppContainer;
  const app = configRoutes(container);
  return { container, app };
}

afterAll(async () => {
  await rm(tmpRoot, { recursive: true, force: true });
});

describe('config routes', () => {
  test('GET returns approvals and vision', async () => {
    const { app } = makeHarness();
    const res = await app.handle(new Request('http://localhost/config'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      features: {
        approvals: 'auto-all',
        vision: { enabled: true, max_images_per_call: 4 },
      },
    });
  });

  test('PATCH validates, writes the file atomically, preserves unknown keys and updates memory', async () => {
    await mkdir(podletDir, { recursive: true });
    const configPath = join(podletDir, 'config.json');
    await writeFile(
      configPath,
      JSON.stringify(
        {
          server: { port: 4321 },
          database: { path: 'custom.db' },
          custom: { keep: 'me' },
          features: {
            somethingElse: 'keep',
            vision: { enabled: false, max_images_per_call: 2 },
          },
        },
        null,
        2,
      ),
    );

    const { app, container } = makeHarness();
    const res = await app.handle(
      new Request('http://localhost/config', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ features: { approvals: 'deny-all' } }),
      }),
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      features: {
        approvals: 'deny-all',
        vision: { enabled: true, max_images_per_call: 4 },
      },
    });
    expect(container.initConfig.approvals).toBe('deny-all');

    const saved = JSON.parse(await readFile(configPath, 'utf8'));
    expect(saved.features.approvals).toBe('deny-all');
    expect(saved.server).toEqual({ port: 4321 });
    expect(saved.database).toEqual({ path: 'custom.db' });
    expect(saved.custom).toEqual({ keep: 'me' });
    expect(saved.features.vision).toEqual({ enabled: false, max_images_per_call: 2 });
    expect(saved.features.somethingElse).toBe('keep');
  });

  test('PATCH rejects an invalid mode with 400', async () => {
    const { app, container } = makeHarness();
    const res = await app.handle(
      new Request('http://localhost/config', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ features: { approvals: 'not-a-mode' } }),
      }),
    );
    expect(res.status).toBe(400);
    expect(container.initConfig.approvals).toBe('auto-all');
  });
});
