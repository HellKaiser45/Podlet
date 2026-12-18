import { describe, test, expect } from 'bun:test';
import {
  EXIT_OK,
  EXIT_GENERAL_ERROR,
  EXIT_USAGE,
  EXIT_DENIED_BY_POLICY,
  EXIT_TIMEOUT,
  EXIT_INTERRUPTED,
  EXIT_SIGINT,
  exitCodeForResult,
  exitCodeForStopReason,
} from './exit-codes';
import type { CliResultRecord } from '@podlet/types';

const record = (overrides: Partial<CliResultRecord> = {}): CliResultRecord => ({
  subtype: 'success',
  isError: false,
  result: 'ok',
  stopReason: 'end_turn',
  numTurns: 1,
  usage: {},
  ...overrides,
});

describe('exit codes', () => {
  test('constants match the contract', () => {
    expect(EXIT_OK).toBe(0);
    expect(EXIT_GENERAL_ERROR).toBe(1);
    expect(EXIT_USAGE).toBe(2);
    expect(EXIT_DENIED_BY_POLICY).toBe(3);
    expect(EXIT_TIMEOUT).toBe(4);
    expect(EXIT_INTERRUPTED).toBe(5);
    expect(EXIT_SIGINT).toBe(130);
  });

  test('exitCodeForResult maps result records', () => {
    expect(exitCodeForResult(record())).toBe(EXIT_OK);
    // Success subtype can still carry isError:true -> failure.
    expect(exitCodeForResult(record({ isError: true }))).toBe(EXIT_GENERAL_ERROR);
    expect(exitCodeForResult(record({ subtype: 'error_during_execution', isError: true }))).toBe(EXIT_GENERAL_ERROR);
    expect(exitCodeForResult(record({ subtype: 'error_denied', isError: true, stopReason: null }))).toBe(EXIT_DENIED_BY_POLICY);
    expect(exitCodeForResult(record({ subtype: 'error_timeout', isError: true, stopReason: null }))).toBe(EXIT_TIMEOUT);
    expect(exitCodeForResult(record({ subtype: 'error_cancelled', isError: true, stopReason: null }))).toBe(EXIT_INTERRUPTED);
    expect(exitCodeForResult(record({ stopReason: 'denied' }))).toBe(EXIT_DENIED_BY_POLICY);
    expect(exitCodeForResult(record({ stopReason: 'timeout' }))).toBe(EXIT_TIMEOUT);
    expect(exitCodeForResult(record({ stopReason: 'cancelled' }))).toBe(EXIT_INTERRUPTED);
    expect(exitCodeForResult(record({ stopReason: 'sigint' }))).toBe(EXIT_SIGINT);
    expect(exitCodeForResult(null)).toBe(EXIT_GENERAL_ERROR);
  });

  test('exitCodeForStopReason maps known reasons and returns null otherwise', () => {
    expect(exitCodeForStopReason('end_turn')).toBeNull();
    expect(exitCodeForStopReason(undefined)).toBeNull();
    expect(exitCodeForStopReason('SIGINT')).toBe(EXIT_SIGINT);
    expect(exitCodeForStopReason('interrupted')).toBe(EXIT_INTERRUPTED);
  });
});
