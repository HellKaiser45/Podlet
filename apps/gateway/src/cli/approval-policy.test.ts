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
    // Even an auto-safe request cannot allow a risky tool without a client.
    expect(decideApproval({ canClientAnswer: false, mode: 'auto-safe', toolRisk: 'high' })).toEqual({
      decision: 'deny',
      reason: 'no-client',
    });
  });

  test('auto-safe allows only read-only/low risk, otherwise denies', () => {
    expect(decideApproval({ canClientAnswer: true, mode: 'auto-safe', toolRisk: 'read-only' }).decision).toBe('allow');
    expect(decideApproval({ canClientAnswer: true, mode: 'auto-safe', toolRisk: 'low' }).decision).toBe('allow');
    expect(decideApproval({ canClientAnswer: true, mode: 'auto-safe', toolRisk: 'high' }).decision).toBe('deny');
    expect(decideApproval({ canClientAnswer: true, mode: 'auto-safe', toolRisk: 'unknown' }).decision).toBe('deny');
    expect(decideApproval({ canClientAnswer: true, mode: 'auto-safe' }).decision).toBe('deny');

    // Without a client, auto-safe still allows the safe risks only.
    expect(decideApproval({ canClientAnswer: false, mode: 'auto-safe', toolRisk: 'read-only' }).decision).toBe('allow');
    expect(decideApproval({ canClientAnswer: false, mode: 'auto-safe', toolRisk: 'high' }).decision).toBe('deny');
  });

  test('auto-all allows everything', () => {
    expect(decideApproval({ canClientAnswer: true, mode: 'auto-all', toolRisk: 'high' })).toEqual({
      decision: 'allow',
      reason: 'auto-all',
    });
    expect(decideApproval({ canClientAnswer: false, mode: 'auto-all', toolRisk: 'high' })).toEqual({
      decision: 'allow',
      reason: 'auto-all',
    });
  });

  test('deny-all always denies', () => {
    for (const canClientAnswer of [true, false]) {
      for (const toolRisk of ['read-only', 'low', 'high', 'unknown']) {
        const out = decideApproval({ canClientAnswer, mode: 'deny-all', toolRisk });
        expect(out.decision).toBe('deny');
        expect(out.reason).toBe('deny-all');
      }
    }
  });

  test('ask mode asks only when a client can answer', () => {
    expect(decideApproval({ canClientAnswer: true, mode: 'ask', toolRisk: 'high' }).decision).toBe('ask');
    expect(decideApproval({ canClientAnswer: true, toolRisk: 'high' }).decision).toBe('ask');
    expect(decideApproval({ canClientAnswer: false, toolRisk: 'high' }).decision).toBe('deny');
  });
});
