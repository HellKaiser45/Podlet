import { describe, expect, test } from 'bun:test';
import { condenseHistoryForPersistence } from './orchestrator';
import type { LiteLLMMessage } from './types';

function toolCall(id: string, name: string) {
  return { id, type: 'function' as const, function: { name, arguments: '{}' } };
}

describe('condenseHistoryForPersistence', () => {
  test('keeps user messages and assistant prose as-is', () => {
    const user: LiteLLMMessage = { role: 'user', content: 'do the thing' };
    const prose: LiteLLMMessage = { role: 'assistant', content: 'All done.' };
    const out = condenseHistoryForPersistence([user, prose]);

    expect(out).toHaveLength(2);
    expect(out[0]).toBe(user);
    expect(out[1]).toBe(prose);
    expect(out[1].content).toBe('All done.');
  });

  test('drops tool results but keeps the assistant turn that called the tools', () => {
    const history: LiteLLMMessage[] = [
      { role: 'user', content: 'read it' },
      {
        role: 'assistant',
        content: 'Let me read that file.',
        tool_calls: [toolCall('c1', 'read_file')],
      },
      { role: 'tool', tool_call_id: 'c1', content: 'file body' },
      { role: 'assistant', content: 'Here is what it says.' },
    ];

    const out = condenseHistoryForPersistence(history);

    expect(out).toHaveLength(3);
    expect(out.map(m => m.role)).toEqual(['user', 'assistant', 'assistant']);
    expect(out.some(m => m.role === 'tool')).toBe(false);
    expect(out[1].content).toBe(
      'Let me read that file.\n\n[tool calls omitted from transcript: 1 call]',
    );
    // The assistant prose that follows the tool result is untouched.
    expect(out[2].content).toBe('Here is what it says.');
  });

  test('drops tool_calls, reasoning_content and thinking_blocks from the kept assistant copy', () => {
    const assistant: LiteLLMMessage = {
      role: 'assistant',
      content: 'Reading it.',
      tool_calls: [toolCall('c1', 'read_file')],
      reasoning_content: 'I should read the file.',
      thinking_blocks: [],
    };
    const history: LiteLLMMessage[] = [
      { role: 'user', content: 'read it' },
      assistant,
      { role: 'tool', tool_call_id: 'c1', content: 'file body' },
    ];
    const snapshot = JSON.stringify(history);

    const out = condenseHistoryForPersistence(history);

    expect(out).toHaveLength(2);
    // A persisted assistant turn must not claim tool calls whose results are gone.
    expect('tool_calls' in out[1]).toBe(false);
    expect('reasoning_content' in out[1]).toBe(false);
    expect('thinking_blocks' in out[1]).toBe(false);
    expect(out[1].role).toBe('assistant');
    expect(out[1].content).toBe(
      'Reading it.\n\n[tool calls omitted from transcript: 1 call]',
    );
    expect('tool_calls' in assistant).toBe(true);
    expect(JSON.stringify(history)).toBe(snapshot);
  });

  test('does not mutate the input messages', () => {
    const assistant: LiteLLMMessage = {
      role: 'assistant',
      content: 'Reading.',
      tool_calls: [toolCall('c1', 'read_file'), toolCall('c2', 'write_file')],
    };
    const history: LiteLLMMessage[] = [{ role: 'user', content: 'go' }, assistant];
    const snapshot = JSON.stringify(history);

    const out = condenseHistoryForPersistence(history);

    expect(JSON.stringify(history)).toBe(snapshot);
    expect(out[1]).not.toBe(assistant);
    expect(out[1]).toEqual({
      role: 'assistant',
      content: 'Reading.\n\n[tool calls omitted from transcript: 2 calls]',
    });
    expect((history[1] as { tool_calls?: unknown[] }).tool_calls).toHaveLength(2);
  });

  test('counts every call in the batch, duplicates included', () => {
    const history: LiteLLMMessage[] = [
      { role: 'user', content: 'go' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          toolCall('c1', 'read_file'),
          toolCall('c2', 'read_file'),
          toolCall('c3', 'write_file'),
          toolCall('c4', 'read_file'),
          toolCall('c5', 'read_file'),
          toolCall('c6', 'read_file'),
        ],
      },
    ];

    const out = condenseHistoryForPersistence(history);

    expect(out[1].content).toBe('[tool calls omitted from transcript: 6 calls]');
  });

  test('never leaks a tool name into the persisted transcript', () => {
    const history: LiteLLMMessage[] = [
      { role: 'user', content: 'go' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'c1', type: 'function', function: { name: '', arguments: '{}' } },
          { id: 'c2', type: 'function', function: { arguments: '{}' } },
          toolCall('c3', 'agent_Fund-Quant'),
        ] as any,
      },
    ];

    const out = condenseHistoryForPersistence(history);

    expect(out[1].content).toBe('[tool calls omitted from transcript: 3 calls]');
    // A retaking agent may not own the tool it reads named here: the marker
    // must not be an invitation to call it.
    expect(JSON.stringify(out)).not.toContain('agent_Fund-Quant');
    expect(JSON.stringify(out)).not.toContain('unknown');
  });

  test('null or empty content becomes just the marker', () => {
    const history: LiteLLMMessage[] = [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: null, tool_calls: [toolCall('c1', 'read_file')] },
      { role: 'assistant', content: '', tool_calls: [toolCall('c2', 'read_file')] },
    ];

    const out = condenseHistoryForPersistence(history);

    expect(out[1].content).toBe('[tool calls omitted from transcript: 1 call]');
    expect(out[2].content).toBe('[tool calls omitted from transcript: 1 call]');
  });

  test('array content gets the marker as an appended text part, original parts preserved', () => {
    const part = { type: 'text' as const, text: 'Looking at the screenshot.' };
    const history: LiteLLMMessage[] = [
      { role: 'user', content: 'go' },
      {
        role: 'assistant',
        content: [part],
        tool_calls: [toolCall('c1', 'see_image')],
      },
    ];

    const out = condenseHistoryForPersistence(history);

    expect(Array.isArray(out[1].content)).toBe(true);
    expect(out[1].content).toEqual([
      part,
      { type: 'text', text: '[tool calls omitted from transcript: 1 call]' },
    ]);
    // The original content array itself was not pushed into.
    expect(history[1].content).toEqual([part]);
  });
});
