import { describe, test, expect, afterAll } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createDB } from '../db/db';
import { RunsStore } from './runs-store';
import { EventStore } from './event-store';
import { HistoryCRUDClient } from '../db/db_history_client';
import { FrameCRUDClient } from '../db/db_client';
import { AgentEventStream } from '../stream_handler';
import { cliRoutes } from './routes';
import type AppContainer from '../runtime';

const tmpRoot = await mkdtemp(join(import.meta.dir, '.sessions-delete-test-'));

afterAll(async () => {
  await rm(tmpRoot, { recursive: true, force: true });
});

function makeHarness() {
  const db = createDB('', ':memory:');
  const runsStore = new RunsStore(db);
  const eventStore = new EventStore(db);
  const historyManager = new HistoryCRUDClient(db);
  const frameCRUD = new FrameCRUDClient(db);
  const container = {
    initConfig: { podletDir: tmpRoot },
    runsStore,
    eventStore,
    historyManager,
    frameCRUD,
    eventManager: {} as Record<string, AgentEventStream>,
    orchestrator: { executeAgent: async () => ({ status: 'completed' }) },
  } as unknown as AppContainer;
  const app = cliRoutes(container);
  return { app, runsStore, eventStore, historyManager };
}

function del(app: ReturnType<typeof cliRoutes>, id: string) {
  return app.handle(new Request(`http://localhost/v1/sessions/${id}`, { method: 'DELETE' }));
}

describe('DELETE /v1/sessions/:id', () => {
  test('deletes the history row, its runs, and its run events', async () => {
    const { app, runsStore, eventStore, historyManager } = makeHarness();
    await historyManager.create('session-a', [{ role: 'user', content: 'hello' }]);
    await runsStore.createRun({ runId: 'run-a1', sessionId: 'session-a', agentId: 'default', source: 'api' });
    await runsStore.transitionRun('run-a1', 'done');
    await eventStore.appendEvent('run-a1', 'run_started', { agentId: 'default' });
    await eventStore.appendEvent('run-a1', 'run_finished', { status: { state: 'done' } });

    const res = await del(app, 'session-a');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: 'session-a', deletedRuns: 1 });
    expect(await historyManager.exists('session-a')).toBe(false);
    expect(await runsStore.getRun('run-a1')).toBeNull();
    expect(await eventStore.readEventsSince('run-a1', 0)).toEqual([]);
  });

  test('returns 409 when the latest run is working', async () => {
    const { app, runsStore, historyManager } = makeHarness();
    await historyManager.create('session-b', [{ role: 'user', content: 'busy' }]);
    await runsStore.createRun({ runId: 'run-b1', sessionId: 'session-b', agentId: 'default', source: 'api' });

    const res = await del(app, 'session-b');
    expect(res.status).toBe(409);
    const body = (await res.json()) as { message: string };
    expect(body.message).toMatch(/working/);
    expect(await historyManager.exists('session-b')).toBe(true);
    expect(await runsStore.getRun('run-b1')).not.toBeNull();
  });

  test('returns 409 when the latest run is blocked', async () => {
    const { app, runsStore, historyManager } = makeHarness();
    await historyManager.create('session-c', [{ role: 'user', content: 'approve me' }]);
    await runsStore.createRun({ runId: 'run-c1', sessionId: 'session-c', agentId: 'default', source: 'api' });
    await runsStore.transitionRun('run-c1', 'blocked', { waitingFor: 'permission' });

    const res = await del(app, 'session-c');
    expect(res.status).toBe(409);
    const body = (await res.json()) as { message: string };
    expect(body.message).toMatch(/blocked/);
    expect(await historyManager.exists('session-c')).toBe(true);
  });

  test('returns 404 for an unknown session', async () => {
    const { app } = makeHarness();
    const res = await del(app, 'session-missing');
    expect(res.status).toBe(404);
  });
});
