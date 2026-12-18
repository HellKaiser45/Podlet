import type { ApprovalMode } from '@podlet/types';

export type { ApprovalMode };

export type ApprovalDecision = 'ask' | 'allow' | 'deny';

export interface DecideApprovalInput {
  /** Whether a UI/client is attached and can answer an approval card. */
  canClientAnswer: boolean;
  /** Absent defaults to 'ask' when a client can answer, deny otherwise. */
  mode?: ApprovalMode;
}

export interface ApprovalPolicyResult {
  decision: ApprovalDecision;
  reason: string;
}

/**
 * Pure approval decision table for headless and interactive runs.
 *
 * Modes:
 *  - 'auto-all'  — allow everything, with or without a client.
 *  - 'ask'       — ask the client when it can answer; deny ('no-client') otherwise.
 *  - 'deny-all'  — deny everything.
 *
 * Never hangs: with no answer-capable client the default outcome is deny
 * (reason 'no-client'); only 'auto-all' allows without a client.
 */
export function decideApproval(input: DecideApprovalInput): ApprovalPolicyResult {
  const mode = input.mode ?? 'ask';

  if (mode === 'deny-all') {
    return { decision: 'deny', reason: 'deny-all' };
  }

  if (mode === 'auto-all') {
    return { decision: 'allow', reason: 'auto-all' };
  }

  if (!input.canClientAnswer) {
    return { decision: 'deny', reason: 'no-client' };
  }

  return { decision: 'ask', reason: 'ask' };
}
