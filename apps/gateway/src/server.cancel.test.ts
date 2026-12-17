import { describe, test, expect, afterAll } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { chatRoutes } from './server';
import { AgentEventStream } from './stream_handler';
import type AppContainer from './runtime';

// The cancel route and reaper only touch initConfig.podletDir and eventManager,
// so a minimal stand-in lets us exercise the real route without booting the
// DB, python or API keys the full stack needs.
const tmpRoot = await mkdtemp(join(import.meta.dir, '.cancel-test-'));

afterAll(async () => {
  await rm(tmpRoot, { recursive: true, force: true });
});

function makeHarness() {
  const container = {
    initConfig: { podletDir: tmpRoot },
    eventManager: {} as Record<string, AgentEventStream>,
  } as unknown as AppContainer;
  const app = chatRoutes(container);
  const cancel = (runId: string) =>
    app.handle(new Request(`http://localhost/chat/${runId}/cancel`, { method: 'POST' }));
  return { container, cancel };
}

describe('POST /chat/:runid/cancel', () => {
  test('forces a stuck run terminal after the grace window', async () => {
    const { container, cancel } = makeHarness();
    const session = new AgentEventStream(join(tmpRoot, 'forced.log'));
    // No abort listener and no loop calling finish(): simulates a tool that
    // ignores the AbortSignal, so the session never settles on its own.
    container.eventManager['run-forced'] = session;

    const started = Date.now();
    const res = await cancel('run-forced');
    const elapsed = Date.now() - started;

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ status: 'cancelled', forced: true });
    expect(elapsed).toBeGreaterThanOrEqual(9_000);
    expect(elapsed).toBeLessThan(14_000);
    expect(session.status).toBe('cancelled');
    expect(container.eventManager['run-forced']).toBeUndefined();

    // A late emit from the still-running loop is dropped: push() no-ops on a
    // terminal session, so the count does not move.
    const countBefore = session.count;
    session.push({ type: 'RUN_ERROR', message: 'late' } as any);
    expect(session.count).toBe(countBefore);
  }, 20_000);

  test('happy path (settles promptly) is unchanged and reports non-forced', async () => {
    const { container, cancel } = makeHarness();
    const session = new AgentEventStream(join(tmpRoot, 'happy.log'));
    // A well-behaved loop that finishes itself when the signal aborts.
    session.signal.addEventListener('abort', () => {
      void session.finish('cancelled');
    });
    container.eventManager['run-happy'] = session;

    const started = Date.now();
    const res = await cancel('run-happy');
    const elapsed = Date.now() - started;

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ status: 'cancelled', forced: false });
    expect(elapsed).toBeLessThan(2_000);
    expect(session.status).toBe('cancelled');
  }, 20_000);

  test('unknown run stays 404 and does not throw', async () => {
    const { cancel } = makeHarness();
    const res = await cancel('does-not-exist');
    expect(res.status).toBe(404);
    const body = (await res.json()) as { message?: string };
    expect(body.message).toContain('No active run for runId: does-not-exist');
  });
});
