import type { LiteLLMMessage } from '../types';
import { isAssistantWithToolCalls } from '../types';

/**
 * The text of one message: a plain string, or the text parts of a content
 * array joined by newlines. Media parts are ignored. Returns '' when the
 * message carries no text at all.
 */
export function messageText(message: LiteLLMMessage | undefined | null): string {
  if (!message) return '';
  const content = (message as { content?: unknown }).content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter(
        (part): part is { type: string; text?: string } =>
          !!part && typeof part === 'object' && (part as { type?: unknown }).type === 'text',
      )
      .map((part) => part.text ?? '')
      .filter((value) => value.length > 0)
      .join('\n');
  }
  return '';
}

/** What the turn in flight has done so far, counted after the last user message. */
export interface CurrentTurnStats {
  /** Tool calls issued after the last user message. */
  callCount: number;
  /** Tool results received after the last user message. */
  resultCount: number;
  /** The tool names in call order, duplicates kept. */
  names: string[];
  /** Text of the assistant messages after the last user message, joined. */
  assistantText: string;
  /** Index of the last user message in the history, -1 when there is none. */
  lastUserIndex: number;
}

/**
 * Pure: counts only what happened after the last user message. Earlier turns
 * are already the compressed record and must not count towards the live turn.
 * Shared by the per-iteration prompt section and the unverified-claim detector
 * so both agree on what "this turn" means.
 */
export function currentTurnStats(history: LiteLLMMessage[]): CurrentTurnStats {
  const messages = Array.isArray(history) ? history : [];

  let lastUserIndex = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'user') {
      lastUserIndex = i;
      break;
    }
  }
  const slice = lastUserIndex === -1 ? messages : messages.slice(lastUserIndex + 1);

  let callCount = 0;
  let resultCount = 0;
  const names: string[] = [];
  const assistantTexts: string[] = [];

  for (const message of slice) {
    if (!message) continue;
    if (isAssistantWithToolCalls(message)) {
      callCount += message.tool_calls.length;
      for (const call of message.tool_calls) {
        // ChatCompletionMessageToolCall is a union that also covers the custom
        // (non-function) tool shape, so read the name off the function variant.
        names.push((call as { function?: { name?: string } }).function?.name || 'unknown');
      }
      continue;
    }
    if (message.role === 'tool') {
      resultCount += 1;
      continue;
    }
    if (message.role === 'assistant') {
      const text = messageText(message);
      if (text.length > 0) assistantTexts.push(text);
    }
  }

  return { callCount, resultCount, names, assistantText: assistantTexts.join('\n'), lastUserIndex };
}
