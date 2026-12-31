import type { LiteLLMMessage } from '../types';
import { currentTurnStats } from './turn-stats';

/**
 * Words that make a turn-ending message a "the work is done" claim. Kept
 * narrow on purpose: this feeds a log line, not a block, and a false positive
 * on a harmless answer would be noise in the operator's log.
 */
const CLAIM_PATTERN =
  /\b(done|completed?|finished|implemented|fixed|pushed|committed|merged|deployed|installed|updated|created|wrote|added|removed|deleted|resolved|verified|all tests pass(?:ed)?|tests pass(?:ed)?)\b/i;

export interface UnverifiedClaim {
  /** The claim verb that matched. */
  matched: string;
  /** The assistant text that carried the claim. */
  text: string;
}

/**
 * The condensed-history failure mode, made observable: the model ends a turn
 * with a "done / pushed / verified" answer while it called no tool at all in
 * that turn — it copied the shape of the saved transcript instead of acting.
 * The history guard in the prompt discourages this; this detector reports it
 * when it still happens.
 *
 * Returns null when the turn used any tool (the claim may then be legitimate)
 * or when the text carries no claim verb.
 */
export function detectUnverifiedCompletion(history: LiteLLMMessage[]): UnverifiedClaim | null {
  const { callCount, assistantText } = currentTurnStats(history);
  if (callCount > 0) return null;

  const text = assistantText.trim();
  if (text.length === 0) return null;

  const match = CLAIM_PATTERN.exec(text);
  if (!match) return null;

  return { matched: match[0], text };
}
