import { describe, test, expect } from 'bun:test';
import { resolveApprovalsMode } from '@podlet/config';

describe('resolveApprovalsMode', () => {
  test('defaults to auto-all when features are missing', () => {
    expect(resolveApprovalsMode(undefined)).toBe('auto-all');
    expect(resolveApprovalsMode({})).toBe('auto-all');
  });

  test('legacy safemode: true maps to ask', () => {
    expect(resolveApprovalsMode({ safemode: true })).toBe('ask');
  });

  test('legacy safemode: false maps to auto-all', () => {
    expect(resolveApprovalsMode({ safemode: false })).toBe('auto-all');
  });

  test('an explicit valid approvals value wins', () => {
    expect(resolveApprovalsMode({ approvals: 'deny-all' })).toBe('deny-all');
    expect(resolveApprovalsMode({ approvals: 'ask', safemode: false })).toBe('ask');
    expect(resolveApprovalsMode({ approvals: 'auto-all', safemode: true })).toBe('auto-all');
  });

  test('an invalid approvals string falls back to auto-all', () => {
    expect(resolveApprovalsMode({ approvals: 'bogus' as any })).toBe('auto-all');
    expect(resolveApprovalsMode({ approvals: 'auto-safe' as any })).toBe('auto-all');
    expect(resolveApprovalsMode({ approvals: 'bogus' as any, safemode: true })).toBe('auto-all');
  });
});
