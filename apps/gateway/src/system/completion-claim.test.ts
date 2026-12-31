import { describe, expect, test } from 'bun:test';
import { detectUnverifiedCompletion } from './completion-claim';
import type { LiteLLMMessage } from '../types';

describe('detectUnverifiedCompletion', () => {
  test('flags a work-done claim when the turn called no tool', () => {
    const history: LiteLLMMessage[] = [
      { role: 'user', content: 'fix the failing test' },
      { role: 'assistant', content: 'Done — fixed and all tests pass.' },
    ];

    const hit = detectUnverifiedCompletion(history);

    expect(hit).not.toBeNull();
    expect(hit!.matched.toLowerCase()).toBe('done');
    expect(hit!.text).toBe('Done — fixed and all tests pass.');
  });

  test('does not flag a claim when the turn called a tool', () => {
    const history: LiteLLMMessage[] = [
      { role: 'user', content: 'fix the failing test' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'execute_shell', arguments: '{}' } }],
      },
      { role: 'tool', tool_call_id: 'c1', content: 'ok' },
      { role: 'assistant', content: 'Fixed — the test passes now.' },
    ];

    expect(detectUnverifiedCompletion(history)).toBeNull();
  });

  test('a claim from an earlier turn does not count for this turn', () => {
    const history: LiteLLMMessage[] = [
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'Committed and pushed.' },
      { role: 'user', content: 'what does this function do?' },
      { role: 'assistant', content: 'It parses the header and returns a map.' },
    ];

    expect(detectUnverifiedCompletion(history)).toBeNull();
  });

  test('a plain answer with no claim verb is not flagged', () => {
    const history: LiteLLMMessage[] = [
      { role: 'user', content: 'explain this file' },
      { role: 'assistant', content: 'This module reads the config and exposes three helpers.' },
    ];

    expect(detectUnverifiedCompletion(history)).toBeNull();
  });

  test('ignores an empty or whitespace-only answer', () => {
    expect(detectUnverifiedCompletion([
      { role: 'user', content: 'go' },
      { role: 'assistant', content: '   ' },
    ] as LiteLLMMessage[])).toBeNull();
    expect(detectUnverifiedCompletion([
      { role: 'user', content: 'go' },
    ] as LiteLLMMessage[])).toBeNull();
  });

  test('reads the text out of an array content', () => {
    const history: LiteLLMMessage[] = [
      { role: 'user', content: 'go' },
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'All done, I updated the schema.' }],
      } as unknown as LiteLLMMessage,
    ];

    const hit = detectUnverifiedCompletion(history);
    expect(hit).not.toBeNull();
    expect(hit!.text).toContain('All done');
  });
});
