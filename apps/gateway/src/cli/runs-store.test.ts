import { describe, test, expect } from 'bun:test';
import { createDB } from '../db/db';
import { RunsStore } from './runs-store';

function newStore(): RunsStore {
  const db = createDB('', ':memory:');
  return new RunsStore(db);
}

const base = {
  runId: 'run-1',
  sessionId: 'session-1',
  agentId: 'agent-1',
  source: 'ui' as const,
};

describe('RunsStore state machine', () => {
  test('createRun starts in working and getRun returns it', async () => {
    const store = newStore();
    await store.createRun(base);

    const run = await store.getRun('run-1');
    expect(run).not.toBeNull();
    expect(run!.state).toBe('working');
    expect(run!.waitingFor).toBeNull();
    expect(run!.source).toBe('ui');
    expect(run!.endedAt).toBeNull();
    expect(run!.numTurns).toBe(0);
  });

  test('working -> blocked -> working is legal and records waitingFor', async () => {
    const store = newStore();
    await store.createRun(base);

    await store.transitionRun('run-1', 'blocked', { waitingFor: 'permission' });
    let run = await store.getRun('run-1');
    expect(run!.state).toBe('blocked');
    expect(run!.waitingFor).toBe('permission');

    await store.transitionRun('run-1', 'working');
    run = await store.getRun('run-1');
    expect(run!.state).toBe('working');
    expect(run!.waitingFor).toBeNull();
  });

  test('working/blocked -> done|failed|stopped is legal and writes result', async () => {
    for (const terminal of ['done', 'failed', 'stopped'] as const) {
      const store = newStore();
      await store.createRun(base);
      if (terminal !== 'done') await store.transitionRun('run-1', 'blocked');

      const result = {
        subtype: terminal === 'done' ? 'success' as const : 'error_during_execution' as const,
        isError: terminal === 'failed',
        result: 'final text',
        stopReason: terminal === 'done' ? 'end_turn' : 'error',
        numTurns: 3,
        usage: {},
      };
      const run = await store.transitionRun('run-1', terminal, { result });
      expect(run.state).toBe(terminal);
      expect(run.waitingFor).toBeNull();
      expect(run.endedAt).not.toBeNull();
      expect(run.numTurns).toBe(3);
      expect(run.result).toEqual(result);
    }
  });

  test('illegal transitions are rejected (blocked -> blocked, terminal immutable)', async () => {
    const store = newStore();
    await store.createRun(base);

    await store.transitionRun('run-1', 'blocked');
    await expect(store.transitionRun('run-1', 'blocked')).rejects.toThrow(/Illegal run transition/);

    await store.transitionRun('run-1', 'done');
    for (const to of ['working', 'blocked', 'failed', 'stopped'] as const) {
      await expect(store.transitionRun('run-1', to)).rejects.toThrow(/Illegal run transition/);
    }
  });

  test('working -> working is rejected', async () => {
    const store = newStore();
    await store.createRun(base);
    await expect(store.transitionRun('run-1', 'working')).rejects.toThrow(/Illegal run transition/);
  });

  test('transitioning a missing run throws', async () => {
    const store = newStore();
    await expect(store.transitionRun('missing', 'done')).rejects.toThrow(/Run not found/);
  });

  test('latestRunForSession returns newest and listRuns filters/orders', async () => {
    const store = newStore();
    await store.createRun({ ...base, runId: 'run-old', startedAt: new Date(1000) });
    await store.createRun({ ...base, runId: 'run-new', startedAt: new Date(2000) });
    await store.createRun({ ...base, runId: 'run-other', sessionId: 'session-2', startedAt: new Date(3000) });

    const latest = await store.latestRunForSession('session-1');
    expect(latest!.runId).toBe('run-new');

    const all = await store.listRuns();
    expect(all.map((r) => r.runId)).toEqual(['run-other', 'run-new', 'run-old']);
    expect(await store.latestRunForSession('no-such-session')).toBeNull();
  });
});
