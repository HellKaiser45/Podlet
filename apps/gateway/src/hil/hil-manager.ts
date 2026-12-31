import { PendingApproval } from "../types";
import { ChatCompletionMessageToolCall } from "openai/resources/index";
import { decideApproval, type ApprovalMode } from "../cli/approval-policy";

// Core tools are a closed, known set, so they are listed explicitly rather than
// keyword-matched. Keyword matching silently missed `apply_diff` and
// `stage_files` (neither contains an "editing" keyword) even though they have
// the same capability as `write_file`. Listing them means a new core tool has to
// be classified here (read-only or gated) instead of inheriting a guess.
// Keep in sync with CORE_TOOL_NAMES in ../tools/core/core_tools.ts.

/** Core tools that only read: never gated. */
export const CORE_READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  'read_file',
  'see_image',
  // ask_parent mutates nothing: it suspends the child and hands the question to
  // the delegating agent. Gating it would put an approval card in front of a
  // question, which nobody could answer before the question is answered.
  'ask_parent',
]);

/** Core tools that mutate state or run code: always gated. */
export const CORE_GATED_TOOLS: ReadonlySet<string> = new Set([
  'execute_shell',
  'write_file',
  'apply_diff',
  'stage_files',
]);

/** The full core tool set (read-only + gated). */
export const CORE_TOOL_NAMES: ReadonlySet<string> = new Set([
  ...CORE_READ_ONLY_TOOLS,
  ...CORE_GATED_TOOLS,
]);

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

        // deny-all and headless ask never create a card: resolve through the
        // policy and turn a denial into a rejected approval the loop handles as
        // a tool error.
        if (mode === 'deny-all' || options?.headless) {
          const { reason } = decideApproval({
            canClientAnswer: options?.canClientAnswer ?? options?.headless !== true,
            mode,
          });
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
    // Core tools: explicit list, no guessing.
    if (CORE_GATED_TOOLS.has(toolName)) return true;
    if (CORE_READ_ONLY_TOOLS.has(toolName)) return false;

    // Everything else (MCP tools, agent-as-tool) has no closed set, so fall back
    // to the keyword heuristic.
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
