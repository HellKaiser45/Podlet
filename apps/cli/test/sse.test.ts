import { describe, test, expect } from 'bun:test';
import type { CliEvent } from '@podlet/types';
import {
  advanceSeq,
  eventsUrl,
  MAX_RECONNECT_ATTEMPTS,
  parseSseChunk,
  reconnectPlan,
} from '../src/sse.ts';

function ev(seq: number, type: CliEvent['type'] = 'message_delta'): CliEvent {
  if (type === 'message_delta') {
    return { runId: 'run-1', seq, type: 'message_delta', delta: `d${seq}` };
  }
  return { runId: 'run-1', seq, type: 'run_started', agentId: 'default' };
}

describe('SSE parsing', () => {
  test('parses complete data frames and keeps an incomplete tail', () => {
    const chunk =
      'data: {"runId":"run-1","seq":1,"type":"run_started","agentId":"default"}\n\n' +
      'data: {"runId":"run-1","seq":2,"type":"message_delta","delta":"hi"}\n\n' +
      'data: {"runId":"run-1","seq":3';
    const { events, rest } = parseSseChunk(chunk);
    expect(events.map((e) => e.seq)).toEqual([1, 2]);
    expect(rest).toContain('"seq":3');
  });

  test('ignores heartbeat comments and empty frames', () => {
    const { events, rest } = parseSseChunk(': heartbeat\n\n\n\n');
    expect(events).toEqual([]);
    expect(rest).toBe('');
  });

  test('handles CRLF line endings', () => {
    const chunk = 'data: {"runId":"run-1","seq":1,"type":"run_started","agentId":"default"}\r\n\r\n';
    const { events } = parseSseChunk(chunk);
    expect(events).toHaveLength(1);
    expect(events[0].seq).toBe(1);
  });

  test('skips malformed JSON frames instead of throwing', () => {
    const { events } = parseSseChunk('data: not json\n\n');
    expect(events).toEqual([]);
  });
});

describe('seq tracking and reconnect logic', () => {
  test('eventsUrl carries the since cursor', () => {
    expect(eventsUrl('http://127.0.0.1:3000/', 'run/1', 7)).toBe(
      'http://127.0.0.1:3000/v1/runs/run%2F1/events?since=7',
    );
  });

  test('advanceSeq accepts only strictly newer events and dedupes replay overlap', () => {
    let lastSeq = 0;
    const first = advanceSeq(lastSeq, ev(1));
    expect(first).toEqual({ accept: true, lastSeq: 1 });
    lastSeq = first.lastSeq;

    const duplicate = advanceSeq(lastSeq, ev(1));
    expect(duplicate.accept).toBe(false);
    expect(duplicate.lastSeq).toBe(1);

    const older = advanceSeq(lastSeq, ev(0));
    expect(older.accept).toBe(false);

    const next = advanceSeq(lastSeq, ev(2));
    expect(next).toEqual({ accept: true, lastSeq: 2 });
  });

  test('reconnectPlan backs off exponentially and is bounded', () => {
    const first = reconnectPlan(1);
    expect(first).toEqual({ retry: true, delayMs: 250 });
    expect(reconnectPlan(2).delayMs).toBe(500);
    expect(reconnectPlan(3).delayMs).toBe(1000);
    expect(reconnectPlan(MAX_RECONNECT_ATTEMPTS).retry).toBe(true);
    expect(reconnectPlan(MAX_RECONNECT_ATTEMPTS + 1)).toEqual({ retry: false, delayMs: 0 });
    expect(reconnectPlan(50).retry).toBe(false);
  });

  test('reconnectPlan caps the delay', () => {
    expect(reconnectPlan(10, 20).delayMs).toBe(5000);
  });
});
