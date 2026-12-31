import { describe, expect, test } from 'bun:test';
import { currentTurnStats, messageText } from './turn-stats';
import type { LiteLLMMessage } from '../types';

describe('messageText', () => {
  test('reads a plain string content', () => {
    expect(messageText({ role: 'assistant', content: 'hello' } as LiteLLMMessage)).toBe('hello');
  });

  test('joins the text parts of a content array and ignores media parts', () => {
    const message = {
      role: 'assistant',
      content: [
        { type: 'text', text: 'first' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } },
        { type: 'text', text: 'second' },
      ],
    } as unknown as LiteLLMMessage;
    expect(messageText(message)).toBe('first\nsecond');
  });

  test('returns empty for null content, empty array or a missing message', () => {
    expect(messageText({ role: 'assistant', content: null } as LiteLLMMessage)).toBe('');
    expect(messageText({ role: 'assistant', content: [] } as unknown as LiteLLMMessage)).toBe('');
    expect(messageText(undefined)).toBe('');
    expect(messageText(null)).toBe('');
  });
});

describe('currentTurnStats', () => {
  test('counts only what happened after the last user message', () => {
    const history: LiteLLMMessage[] = [
      { role: 'user', content: 'first turn' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'old', type: 'function', function: { name: 'read_file', arguments: '{}' } }],
      },
      { role: 'tool', tool_call_id: 'old', content: 'old result' },
      { role: 'assistant', content: 'done with the first turn' },
      { role: 'user', content: 'second turn' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'write_file', arguments: '{}' } }],
      },
      { role: 'tool', tool_call_id: 'c1', content: 'ok' },
    ];

    const stats = currentTurnStats(history);

    expect(stats.lastUserIndex).toBe(4);
    expect(stats.callCount).toBe(1);
    expect(stats.resultCount).toBe(1);
    expect(stats.names).toEqual(['write_file']);
    // The previous turn's assistant prose is not part of this turn's text.
    expect(stats.assistantText).toBe('');
  });

  test('reports -1 and zeroes when the history has no user message', () => {
    const stats = currentTurnStats([
      { role: 'assistant', content: 'orphan' },
    ] as LiteLLMMessage[]);
    expect(stats.lastUserIndex).toBe(-1);
    expect(stats.callCount).toBe(0);
    expect(stats.resultCount).toBe(0);
  });

  test('collects the assistant text of the turn', () => {
    const stats = currentTurnStats([
      { role: 'user', content: 'go' },
      { role: 'assistant', content: 'all set' },
    ] as LiteLLMMessage[]);
    expect(stats.assistantText).toBe('all set');
  });
});
