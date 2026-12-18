/// <reference types="bun" />
import { describe, test, expect } from 'bun:test';
import { APPROVAL_SETTINGS } from './approvals';

describe('APPROVAL_SETTINGS', () => {
  test('has exactly 3 entries', () => {
    expect(APPROVAL_SETTINGS).toHaveLength(3);
  });

  test('values are the 3 allowed strings', () => {
    expect(APPROVAL_SETTINGS.map((s) => s.value)).toEqual([
      'auto-all',
      'ask',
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
