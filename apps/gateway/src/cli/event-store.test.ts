import { describe, test, expect } from 'bun:test';
import { createDB } from '../db/db';
import { EventStore } from './event-store';
import type { CliEvent } from '@podlet/types';

function newStore(): EventStore {
  return new EventStore(createDB('', ':memory:'));
}

describe('EventStore', () => {
  test('assigns monotonic per-run seq starting at 1 and isolates runs', async () => {
    const store = newStore();

    const a1 = await store.appendEvent('run-a', 'run_started', { agentId: 'agent-1', sessionId: 'sess-1' });
    const a2 = await store.appendEvent('run-a', 'tool_started', { toolCallId: 'tc-1', toolName: 'read_file' });
    const b1 = await store.appendEvent('run-b', 'run_started', { agentId: 'agent-1' });
    const a3 = await store.appendEvent('run-a', 'run_finished', {
      status: { state: 'done' },
      result: { subtype: 'success', isError: false, result: null, stopReason: 'end_turn', numTurns: 1, usage: {} },
    });

    expect([a1.seq, a2.seq, a3.seq]).toEqual([1, 2, 3]);
    expect(b1.seq).toBe(1);
    expect(a1.type).toBe('run_started');
    expect(a1.runId).toBe('run-a');
    expect((a1 as Extract<CliEvent, { type: 'run_started' }>).agentId).toBe('agent-1');
  });

  test('concurrent appends stay serialized and unique', async () => {
    const store = newStore();
    const events = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        store.appendEvent('run-concurrent', 'message_delta', { delta: `chunk-${i}` }),
      ),
    );
    expect(events.map((e) => e.seq).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  test('readEventsSince replays only seq > cursor in order', async () => {
    const store = newStore();
    for (let i = 1; i <= 5; i++) {
      await store.appendEvent('run-replay', 'message_delta', { delta: `d${i}` });
    }

    const all = await store.readEventsSince('run-replay', 0);
    expect(all.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);

    const tail = await store.readEventsSince('run-replay', 2);
    expect(tail.map((e) => e.seq)).toEqual([3, 4, 5]);
    expect((tail[0] as Extract<CliEvent, { type: 'message_delta' }>).delta).toBe('d3');

    expect(await store.readEventsSince('run-replay', 5)).toEqual([]);
    expect(await store.readEventsSince('other-run', 0)).toEqual([]);
  });

  test('subscribe receives live appends and stops after unsubscribe', async () => {
    const store = newStore();
    const seen: CliEvent[] = [];
    const unsubscribe = store.subscribe('run-live', (event) => seen.push(event));

    await store.appendEvent('run-live', 'message_delta', { delta: 'a' });
    await store.appendEvent('run-live', 'message_delta', { delta: 'b' });
    expect(seen.map((e) => e.seq)).toEqual([1, 2]);

    unsubscribe();
    await store.appendEvent('run-live', 'message_delta', { delta: 'c' });
    expect(seen.map((e) => e.seq)).toEqual([1, 2]);
  });
});
