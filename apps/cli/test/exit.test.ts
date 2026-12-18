import { describe, test, expect } from 'bun:test';
import type { CliResultRecord } from '@podlet/types';
import {
  EXIT_CODES,
  EXIT_DENIED_BY_POLICY,
  EXIT_GENERAL_ERROR,
  EXIT_INTERRUPTED,
  EXIT_OK,
  EXIT_SIGINT,
  EXIT_TIMEOUT,
  EXIT_USAGE,
  exitCodeForResult,
  exitCodeForStopReason,
} from '../src/exit.ts';

function result(overrides: Partial<CliResultRecord>): CliResultRecord {
  return {
    subtype: 'success',
    isError: false,
    result: 'ok',
    stopReason: 'end_turn',
    numTurns: 1,
    usage: {},
    ...overrides,
  };
}

describe('exit codes', () => {
  test('constants match the CLI contract', () => {
    expect(EXIT_OK).toBe(0);
    expect(EXIT_GENERAL_ERROR).toBe(1);
    expect(EXIT_USAGE).toBe(2);
    expect(EXIT_DENIED_BY_POLICY).toBe(3);
    expect(EXIT_TIMEOUT).toBe(4);
    expect(EXIT_INTERRUPTED).toBe(5);
    expect(EXIT_SIGINT).toBe(130);
    expect(EXIT_CODES.deniedByPolicy).toBe(3);
  });

  test('success maps to 0', () => {
    expect(exitCodeForResult(result({}))).toBe(0);
  });

  test('missing result maps to general error', () => {
    expect(exitCodeForResult(null)).toBe(1);
    expect(exitCodeForResult(undefined)).toBe(1);
  });

  test('isError success subtype maps to general error', () => {
    expect(exitCodeForResult(result({ isError: true }))).toBe(1);
  });

  test('non-success subtype maps to general error', () => {
    expect(exitCodeForResult(result({ subtype: 'error_max_turns' }))).toBe(1);
  });

  test('stop reasons drive special exit codes', () => {
    expect(exitCodeForStopReason('sigint')).toBe(130);
    expect(exitCodeForStopReason('timeout')).toBe(4);
    expect(exitCodeForStopReason('cancelled')).toBe(5);
    expect(exitCodeForStopReason('denied-by-policy')).toBe(3);
    expect(exitCodeForStopReason('end_turn')).toBeNull();
  });

  test('result subtypes map when stopReason is unmapped', () => {
    expect(exitCodeForResult(result({ subtype: 'error_denied' }))).toBe(3);
    expect(exitCodeForResult(result({ subtype: 'error_timeout' }))).toBe(4);
    expect(exitCodeForResult(result({ subtype: 'error_cancelled' }))).toBe(5);
  });
});
