import { describe, test, expect } from 'bun:test';
import { decideApproval } from './approval-policy';

describe('decideApproval policy table', () => {
  test('no answer-capable client defaults to deny with reason no-client', () => {
    expect(decideApproval({ canClientAnswer: false })).toEqual({
      decision: 'deny',
      reason: 'no-client',
    });
    expect(decideApproval({ canClientAnswer: false, mode: 'ask' }).decision).toBe('deny');
    expect(decideApproval({ canClientAnswer: false, mode: 'ask' }).reason).toBe('no-client');
  });

  test('auto-all allows everything, with or without a client', () => {
    expect(decideApproval({ canClientAnswer: true, mode: 'auto-all' })).toEqual({
      decision: 'allow',
      reason: 'auto-all',
    });
    expect(decideApproval({ canClientAnswer: false, mode: 'auto-all' })).toEqual({
      decision: 'allow',
      reason: 'auto-all',
    });
  });

  test('deny-all always denies', () => {
    for (const canClientAnswer of [true, false]) {
      const out = decideApproval({ canClientAnswer, mode: 'deny-all' });
      expect(out.decision).toBe('deny');
      expect(out.reason).toBe('deny-all');
    }
  });

  test('ask mode asks only when a client can answer', () => {
    expect(decideApproval({ canClientAnswer: true, mode: 'ask' }).decision).toBe('ask');
    expect(decideApproval({ canClientAnswer: true }).decision).toBe('ask');
    expect(decideApproval({ canClientAnswer: false }).decision).toBe('deny');
  });
});
