/// <reference types="bun" />
import { describe, test, expect } from 'bun:test';
import { buildResumeCommand } from './cli';

describe('buildResumeCommand', () => {
  test('builds the resume command for a session id', () => {
    expect(buildResumeCommand('0198f0c4-1f5a-7b3e-9d2c-0a1b2c3d4e5f'))
      .toBe('podlet run --resume 0198f0c4-1f5a-7b3e-9d2c-0a1b2c3d4e5f');
  });

  test('leaves a plain id unquoted', () => {
    expect(buildResumeCommand('abc')).toBe('podlet run --resume abc');
  });
});
