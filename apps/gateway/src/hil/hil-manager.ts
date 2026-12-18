import { PendingApproval } from "../types";
import { ChatCompletionMessageToolCall } from "openai/resources/index";
import { decideApproval, type ApprovalMode } from "../cli/approval-policy";

export interface HilCheckOptions {
  /** True when the caller cannot answer an approval card (non-interactive client). */
  headless?: boolean;
  approvalMode?: ApprovalMode;
  /** Whether a client is attached to answer. Defaults to !headless. */
  canClientAnswer?: boolean;
}

export class HilManager {
  private safemode: boolean;

  constructor(safe: boolean) {
    this.safemode = safe;
  }

  /**
   * Check if tool calls require approval
   * @returns Array of pending approvals (empty if none needed)
   */
  hilCheck(toolCalls: ChatCompletionMessageToolCall[], options?: HilCheckOptions): PendingApproval[] {
    if (!this.safemode) return [];

    const approvals: PendingApproval[] = [];

    for (const call of toolCalls) {
      if (call.type !== "function" || !call.function) continue;

      if (this.requiresApproval(call.function.name)) {
        const description = `Calling ${call.function.name} with ${call.function.arguments}`;

        if (options?.headless) {
          // Headless runs resolve through the policy instead of suspending for
          // a UI card. A denial is surfaced as a rejected approval so the loop
          // turns it into a tool error the agent can continue from.
          const { decision, reason } = decideApproval({
            canClientAnswer: options.canClientAnswer ?? false,
            mode: options.approvalMode,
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
