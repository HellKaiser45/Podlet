import { PendingApproval } from "../types";
import { ChatCompletionMessageToolCall } from "openai/resources/index";
import { decideApproval, type ApprovalMode } from "../cli/approval-policy";

export interface HilCheckOptions {
  /** True when the caller cannot answer an approval card (non-interactive client). */
  headless?: boolean;
  /** Per-run override; falls back to the configured mode on the manager. */
  approvalMode?: ApprovalMode;
  /** Whether a client is attached to answer. Defaults to !headless. */
  canClientAnswer?: boolean;
}

export class HilManager {
  private approvalMode: ApprovalMode;

  constructor(approvalMode: ApprovalMode = 'auto-all') {
    this.approvalMode = approvalMode;
  }

  /**
   * Check if tool calls require approval
   * @returns Array of pending approvals (empty if none needed)
   */
  hilCheck(toolCalls: ChatCompletionMessageToolCall[], options?: HilCheckOptions): PendingApproval[] {
    const mode = options?.approvalMode ?? this.approvalMode;

    // auto-all: tools run directly, no approval cards.
    if (mode === 'auto-all') return [];

    const approvals: PendingApproval[] = [];

    for (const call of toolCalls) {
      if (call.type !== "function" || !call.function) continue;

      if (this.requiresApproval(call.function.name)) {
        const description = `Calling ${call.function.name} with ${call.function.arguments}`;

        // auto-safe / deny-all never create a card: resolve through the policy
        // and turn a denial into a rejected approval the loop handles as a tool
        // error (tool risk is currently hardcoded high, so auto-safe denies).
        if (mode === 'auto-safe' || mode === 'deny-all') {
          const { decision, reason } = decideApproval({
            canClientAnswer: options?.canClientAnswer ?? options?.headless !== true,
            mode,
            toolRisk: 'high',
          });
          if (decision === 'allow') continue;
          approvals.push({
            tool_call: call,
            requires_approval: true,
            approval_status: {
              approval: "rejected",
              feedback: `Denied by approval policy (${reason})`,
            },
            description,
          });
          continue;
        }

        // ask mode: headless runs resolve through the policy; interactive runs
        // suspend on a pending card as before.
        if (options?.headless) {
          const { decision, reason } = decideApproval({
            canClientAnswer: options.canClientAnswer ?? false,
            mode,
            toolRisk: 'high',
          });
          if (decision === 'allow') continue;
          approvals.push({
            tool_call: call,
            requires_approval: true,
            approval_status: {
              approval: "rejected",
              feedback: `Denied by approval policy (${reason})`,
            },
            description,
          });
          continue;
        }

        approvals.push({
          tool_call: call,
          requires_approval: true,
          approval_status: { approval: "pending" },
          description
        });
      }
    }

    return approvals;
  }

  private requiresApproval(toolName: string): boolean {

    return this.isEditingTool(toolName);

  }

  private isEditingTool(toolName: string): boolean {
    const EDITING_KEYWORDS = [
      'write', 'edit', 'send', 'create', 'delete',
      'update', 'patch', 'post', 'put', 'remove', 'add',
      'execute', 'command', 'run', 'shell'
    ];

    const normalized = toolName.toLowerCase();
    return EDITING_KEYWORDS.some(keyword => normalized.includes(keyword));
  }
}
