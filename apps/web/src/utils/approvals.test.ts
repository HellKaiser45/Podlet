/// <reference types="bun" />
import { describe, test, expect } from 'bun:test';
import { APPROVAL_SETTINGS } from './approvals';

describe('APPROVAL_SETTINGS', () => {
  test('has exactly 4 entries', () => {
    expect(APPROVAL_SETTINGS).toHaveLength(4);
  });

  test('values are the 4 allowed strings', () => {
    expect(APPROVAL_SETTINGS.map((s) => s.value)).toEqual([
      'auto-all',
      'ask',
      'auto-safe',
      'deny-all',
    ]);
  });

  test('labels and descriptions are non-empty', () => {
    for (const setting of APPROVAL_SETTINGS) {
      expect(setting.label.trim().length).toBeGreaterThan(0);
      expect(setting.description.trim().length).toBeGreaterThan(0);
    }
  });
});
