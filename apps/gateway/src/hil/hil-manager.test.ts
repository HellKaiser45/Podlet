import { describe, test, expect } from 'bun:test';
import type { ChatCompletionMessageToolCall } from 'openai/resources/index';
import { HilManager, CORE_READ_ONLY_TOOLS, CORE_GATED_TOOLS, CORE_TOOL_NAMES } from './hil-manager';

const editingCall = {
  id: 'call_1',
  type: 'function',
  function: { name: 'write_file', arguments: '{"path":"a.txt"}' },
} as ChatCompletionMessageToolCall;

const callNamed = (name: string) => ({
  id: `call_${name}`,
  type: 'function',
  function: { name, arguments: '{}' },
}) as ChatCompletionMessageToolCall;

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

  test('ask gates the keyword-less core tools apply_diff and stage_files', () => {
    const hil = new HilManager('ask');
    for (const name of ['apply_diff', 'stage_files']) {
      const result = hil.hilCheck([callNamed(name)]);
      expect(result).toHaveLength(1);
      expect(result[0].approval_status).toEqual({ approval: 'pending' });
    }
  });

  test('ask does not gate the read-only core tools', () => {
    const hil = new HilManager('ask');
    for (const name of ['read_file', 'see_image', 'ask_parent']) {
      expect(hil.hilCheck([callNamed(name)])).toEqual([]);
    }
  });

  test('deny-all rejects the newly gated core tools', () => {
    const hil = new HilManager('deny-all');
    for (const name of ['apply_diff', 'stage_files']) {
      const result = hil.hilCheck([callNamed(name)]);
      expect(result).toHaveLength(1);
      expect(result[0].approval_status.approval).toBe('rejected');
    }
  });

  test('non-core tool without an editing keyword is not gated', () => {
    const hil = new HilManager('ask');
    expect(hil.hilCheck([callNamed('mcpname_search')])).toEqual([]);
  });

  test('non-core tool with an editing keyword is still gated', () => {
    const hil = new HilManager('ask');
    const result = hil.hilCheck([callNamed('mcpname_write_doc')]);
    expect(result).toHaveLength(1);
    expect(result[0].approval_status).toEqual({ approval: 'pending' });
  });

  test('every core tool has a declared gated/not-gated decision', () => {
    const expected: Array<[string, boolean]> = [
      ['read_file', false],
      ['see_image', false],
      ['execute_shell', true],
      ['write_file', true],
      ['apply_diff', true],
      ['stage_files', true],
      // ask_parent suspends the child and hands the question to the parent: it
      // writes nothing, so it is never gated.
      ['ask_parent', false],
    ];
    const hil = new HilManager('ask');

    // The declared lists must cover the whole core set exactly.
    const declared = new Set([...CORE_READ_ONLY_TOOLS, ...CORE_GATED_TOOLS]);
    expect(CORE_TOOL_NAMES.size).toBe(declared.size);
    expect([...declared].sort()).toEqual(expected.map(([name]) => name).sort());

    for (const [name, gated] of expected) {
      expect({ name, gated: CORE_GATED_TOOLS.has(name) }).toEqual({ name, gated });
      const result = hil.hilCheck([callNamed(name)]);
      expect(result).toHaveLength(gated ? 1 : 0);
    }
  });
});
