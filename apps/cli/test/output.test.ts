import { describe, test, expect } from 'bun:test';
import type { CliResultRecord } from '@podlet/types';
import {
  formatEventHuman,
  formatEventJsonl,
  formatRunLine,
  formatSessionLine,
  formatResultOutput,
  isOutputFormat,
} from '../src/output.ts';

const success: CliResultRecord = {
  subtype: 'success',
  isError: false,
  result: 'hello world',
  stopReason: 'end_turn',
  numTurns: 2,
  usage: { inputTokens: 10, outputTokens: 5 },
};

const failure: CliResultRecord = {
  subtype: 'error_during_execution',
  isError: true,
  result: 'boom',
  stopReason: 'error',
  numTurns: 1,
  usage: {},
};

describe('output formatters', () => {
  test('isOutputFormat accepts only the three modes', () => {
    expect(isOutputFormat('text')).toBe(true);
    expect(isOutputFormat('json')).toBe(true);
    expect(isOutputFormat('stream-json')).toBe(true);
    expect(isOutputFormat('xml')).toBe(false);
  });

  test('text mode prints only the final result text', () => {
    expect(formatResultOutput(success, 'text')).toBe('hello world\n');
  });

  test('text mode handles a null result', () => {
    expect(formatResultOutput({ ...success, result: null }, 'text')).toBe('\n');
  });

  test('json mode prints the full CliResultRecord as one JSON document', () => {
    const out = formatResultOutput(success, 'json');
    expect(out.endsWith('\n')).toBe(true);
    const parsed = JSON.parse(out) as CliResultRecord;
    expect(parsed).toEqual(success);
    expect(parsed.isError).toBe(false);
  });

  test('json mode preserves failure fields', () => {
    const parsed = JSON.parse(formatResultOutput(failure, 'json')) as CliResultRecord;
    expect(parsed.isError).toBe(true);
    expect(parsed.subtype).toBe('error_during_execution');
  });

  test('stream-json emits one NDJSON line per event', () => {
    const line = formatEventJsonl({
      runId: 'run-1',
      seq: 3,
      type: 'tool_started',
      toolCallId: 'tc-1',
      toolName: 'read_file',
    });
    expect(line.split('\n')).toHaveLength(2);
    expect(line.endsWith('\n')).toBe(true);
    const parsed = JSON.parse(line.trim());
    expect(parsed.type).toBe('tool_started');
    expect(parsed.seq).toBe(3);
  });

  test('human event formatter covers each event type', () => {
    expect(formatEventHuman({ runId: 'r', seq: 1, type: 'run_started', agentId: 'default' })).toContain('started');
    expect(formatEventHuman({ runId: 'r', seq: 2, type: 'message_delta', delta: 'hi' })).toContain('hi');
    expect(
      formatEventHuman({ runId: 'r', seq: 3, type: 'approval_requested', toolCallId: 'tc-1', toolName: 'write_file' }),
    ).toContain('approval');
    expect(
      formatEventHuman({ runId: 'r', seq: 4, type: 'approval_resolved', toolCallId: 'tc-1', decision: 'denied' }),
    ).toContain('denied');
    expect(
      formatEventHuman({ runId: 'r', seq: 5, type: 'run_finished', status: { state: 'done', result: success }, result: success }),
    ).toContain('done');
    expect(formatEventHuman({ runId: 'r', seq: 6, type: 'error', message: 'uh oh' })).toContain('uh oh');
  });

  test('session and run line formatters are single lines', () => {
    const sessionLine = formatSessionLine({
      id: 'sess-1',
      preview: 'hello',
      label: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      state: 'done',
      waitingFor: null,
      latestRunId: 'run-1',
    });
    expect(sessionLine).toContain('sess-1');
    expect(sessionLine).toContain('done');
    expect(sessionLine).toContain('hello');

    const runLine = formatRunLine({
      runId: 'run-1',
      sessionId: 'sess-1',
      agentId: 'default',
      state: 'working',
      startedAt: '2026-01-01T00:00:00.000Z',
    });
    expect(runLine).toContain('run-1');
    expect(runLine).toContain('working');
  });
});
