import { describe, test, expect } from 'bun:test';
import type { ChatCompletionMessageToolCall } from 'openai/resources/index';
import { HilManager } from './hil-manager';

const editingCall = {
  id: 'call_1',
  type: 'function',
  function: { name: 'write_file', arguments: '{"path":"a.txt"}' },
} as ChatCompletionMessageToolCall;

describe('HilManager approval modes', () => {
  test('auto-all creates no approval cards', () => {
    const hil = new HilManager('auto-all');
    expect(hil.hilCheck([editingCall])).toEqual([]);
    expect(hil.hilCheck([editingCall], { headless: true })).toEqual([]);
  });

  test('ask creates a pending card for an editing tool', () => {
    const hil = new HilManager('ask');
    const result = hil.hilCheck([editingCall]);
    expect(result).toHaveLength(1);
    expect(result[0].approval_status).toEqual({ approval: 'pending' });
  });

  test('deny-all creates no card and rejects the call', () => {
    const hil = new HilManager('deny-all');
    const result = hil.hilCheck([editingCall]);
    expect(result).toHaveLength(1);
    expect(result[0].approval_status.approval).toBe('rejected');
    expect(result[0].approval_status.approval === 'rejected' && result[0].approval_status.feedback).toContain('deny-all');
  });

  test('headless ask denies an editing tool without creating a card', () => {
    const hil = new HilManager('ask');
    const result = hil.hilCheck([editingCall], { headless: true });
    expect(result).toHaveLength(1);
    expect(result[0].approval_status.approval).toBe('rejected');
    expect(result[0].approval_status.approval === 'rejected' && result[0].approval_status.feedback).toContain('no-client');
  });

  test('per-run approvalMode overrides the configured mode', () => {
    const hil = new HilManager('deny-all');
    expect(hil.hilCheck([editingCall], { approvalMode: 'auto-all' })).toEqual([]);
  });
});
