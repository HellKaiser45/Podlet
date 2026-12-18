import type { ApprovalMode } from '@podlet/types';

export type { ApprovalMode };

export type ApprovalDecision = 'ask' | 'allow' | 'deny';

/** Risk classification attached to a tool call by existing capability metadata. */
export type ToolRisk = 'read-only' | 'low' | 'high' | 'unknown';

export interface DecideApprovalInput {
  /** Whether a UI/client is attached and can answer an approval card. */
  canClientAnswer: boolean;
  /** Absent defaults to 'ask' when a client can answer, deny otherwise. */
  mode?: ApprovalMode;
  toolRisk?: ToolRisk | string | null;
}

export interface ApprovalPolicyResult {
  decision: ApprovalDecision;
  reason: string;
}

function isSafeRisk(toolRisk: DecideApprovalInput['toolRisk']): boolean {
  return toolRisk === 'read-only' || toolRisk === 'low';
}

/**
 * Pure approval decision table for headless and interactive runs.
 *
 * Never hangs: with no answer-capable client the default outcome is deny
 * (reason 'no-client'); allow only happens under an explicit opt-in mode.
 */
export function decideApproval(input: DecideApprovalInput): ApprovalPolicyResult {
  const mode = input.mode ?? 'ask';

  if (mode === 'deny-all') {
    return { decision: 'deny', reason: 'deny-all' };
  }

  if (!input.canClientAnswer) {
    if (mode === 'auto-all') {
      return { decision: 'allow', reason: 'auto-all' };
    }
    if (mode === 'auto-safe' && isSafeRisk(input.toolRisk)) {
      return { decision: 'allow', reason: 'auto-safe' };
    }
    return { decision: 'deny', reason: 'no-client' };
  }

  switch (mode) {
    case 'auto-all':
      return { decision: 'allow', reason: 'auto-all' };
    case 'auto-safe':
      return isSafeRisk(input.toolRisk)
        ? { decision: 'allow', reason: 'auto-safe' }
        : { decision: 'deny', reason: 'risk' };
    case 'ask':
    default:
      return { decision: 'ask', reason: 'ask' };
  }
}
