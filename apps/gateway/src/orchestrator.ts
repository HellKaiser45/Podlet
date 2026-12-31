import { EventType } from "@ag-ui/core";
import { AgentChatLoop } from "./agent-loop/chat-loop";
import AppContainer from "./runtime";
import { AgentStackFrame, RunAgentInput, UserDecision, ExecutionContext, AgentState, LiteLLMMessage, DEFAULT_MAX_ITERATIONS, isAssistantWithToolCalls } from "./types";
import { randomUUIDv7 } from "bun";
import { VirtualFileSystem } from "./system/sandbox";
import { modelCapabilities } from "./system/capabilities";
import type { CliResultRecord, RunStatus } from "@podlet/types";
import { isTerminalRunState } from "./cli/runs-store";
import { safeAppendEvent } from "./cli/event-store";
import { detectUnverifiedCompletion } from "./system/completion-claim";
import { messageText } from "./system/turn-stats";


function detectnewleaf(input: AgentStackFrame): boolean {
  if ((!input.pending_approvals || input.pending_approvals.length === 0) && input.status === "suspended") {
    return true
  }
  else if (input.pending_approvals && input.pending_approvals.length > 0 && input.pending_approvals.some(pa => pa.approval_status.approval === "pending")) {
    return true
  }
  else if (input.status === "completed") {
    return false
  }
  // A run cancelled while it was resuming from an approval comes back as an
  // error leaf. It is still the newest leaf of the stack, so it is returned
  // instead of thrown away: EndingEventHandler then persists the partial turn.
  else if (input.status === "error") {
    return true
  }
  else {
    throw new Error(`Unexpected state: ${input.status}`)
  }
}

/**
 * The marker left behind where an assistant message's tool calls were removed.
 * Names keep their order of appearance; consecutive duplicates collapse to
 * `name xN` so a batch of parallel reads stays readable.
 */
function toolCallsOmittedMarker(toolCalls: Array<{ function?: { name?: string } }>): string {
  const parts: string[] = [];
  let current: string | null = null;
  let count = 0;
  const flush = () => {
    if (current === null) return;
    parts.push(count > 1 ? `${current} x${count}` : current);
    current = null;
    count = 0;
  };
  for (const call of toolCalls) {
    const name = call?.function?.name || 'unknown';
    if (name === current) {
      count += 1;
      continue;
    }
    flush();
    current = name;
    count = 1;
  }
  flush();
  return `[tool calls omitted from transcript: ${parts.join(', ')}]`;
}

/**
 * What gets written to the transcript for a saved turn. The turn's tool
 * results are dropped, but an assistant message that called tools is kept as a
 * copy whose content ends with a marker naming the tools: dropping it entirely
 * left a prose-only transcript the model then imitated.
 *
 * The copy carries no `tool_calls` (nor the UI-only `reasoning_content` /
 * `thinking_blocks`): the matching tool results are dropped, and a persisted
 * assistant message whose tool calls have no answering tool messages is
 * rejected by some providers.
 */
export function condenseHistoryForPersistence(history: LiteLLMMessage[]): LiteLLMMessage[] {
  const kept: LiteLLMMessage[] = [];
  for (const message of history) {
    if (message.role === 'user') {
      kept.push(message);
      continue;
    }
    if (message.role !== 'assistant') continue;
    if (!isAssistantWithToolCalls(message)) {
      kept.push(message);
      continue;
    }

    const marker = toolCallsOmittedMarker(message.tool_calls as Array<{ function?: { name?: string } }>);
    const content = (message as { content?: unknown }).content;
    let nextContent: unknown;
    if (typeof content === 'string' && content.length > 0) {
      nextContent = `${content}\n\n${marker}`;
    } else if (Array.isArray(content)) {
      nextContent = [...content, { type: 'text', text: marker }];
    } else {
      nextContent = marker;
    }
    kept.push({ role: 'assistant', content: nextContent } as LiteLLMMessage);
  }
  return kept;
}

export class AgentOrchestrator {
  private appContainer: AppContainer
  constructor(container: AppContainer) {
    this.appContainer = container
  }

  async initFrame(agent: string, message: LiteLLMMessage, runId?: string): Promise<AgentStackFrame> {
    let agentHistory: LiteLLMMessage[] = []
    if (runId) {
      const history = await this.appContainer.historyManager.exists(runId)

      if (history) {
        agentHistory = await this.appContainer.historyManager.getByRunId(runId)
      }
      else {
        await this.appContainer.historyManager.create(runId, [message])
      }
    }
    agentHistory.push(message)
    return {
      frame_id: randomUUIDv7(),
      agent_id: agent,
      history: agentHistory,
      pending_approvals: [],
      status: "running",
    }
  }

  async EndingEventHandler(input: RunAgentInput, res: AgentStackFrame, runId?: string | null) {
    const cancelled = this.appContainer.eventManager[input.runId]?.signal.aborted === true;
    const conversationHistory = condenseHistoryForPersistence(res.history)
    if (res.status === 'running') {
      console.error(`[Orchestrator] Run ${input.runId} ended with status: running`);
      // The loop emits its own descriptive RUN_ERROR for 'error'; a 'running'
      // leaf is a bug in the loop, so this is the only event for it.
      this.appContainer.eventManager[input.runId].push({
        AgentId: input.agentId,
        type: EventType.RUN_ERROR,
        message: `Agent ended unexpectedly with status: running. This indicates a bug in the agent loop.`,
        threadId: input.threadId,
        runId: input.runId,
      })
      return
    }

    if (res.status === 'error') {
      // A failed or user-cancelled run still owns the user's turn and whatever
      // the assistant already produced: dropping it loses the user's message.
      // A user stop is logged separately, so the error line below is reserved
      // for real failures.
      if (cancelled) {
        console.info(`[Orchestrator] Run ${input.runId} cancelled by the user`);
      } else {
        console.error(`[Orchestrator] Run ${input.runId} ended with status: error`);
      }
    }
    else {
      this.appContainer.eventManager[input.runId].push({
        AgentId: input.agentId,
        type: EventType.RUN_FINISHED,
        threadId: input.threadId,
        runId: input.runId,
        result: res,
      })
    }

    // A turn that ends with a work-done claim while calling no tool at all is
    // the condensed-history failure mode: the model copied the outline of the
    // saved transcript instead of acting. The prompt guard discourages it; this
    // makes it visible in the logs when it still happens.
    if (res.status === 'completed') {
      const unverified = detectUnverifiedCompletion(res.history);
      if (unverified) {
        const flat = unverified.text.replace(/\s+/g, ' ');
        const snippet = flat.length > 160 ? `${flat.slice(0, 160)}…` : flat;
        console.warn(
          `[Orchestrator] Run ${input.runId} ended claiming work ("${unverified.matched}") with zero tool calls this turn — no tool result verified it: ${snippet}`,
        );
      }
    }

    // Persist on every terminal status, including 'suspended'. update() replaces
    // the whole history, so the suspended turn (the user message) must be made
    // durable here: it has to survive a gateway restart, and a browser that
    // reloads while the run awaits approval must find it in history. The
    // resumed turn replaces the history with the complete one when it ends.
    await this.appContainer.historyManager.update(input.runId, conversationHistory)

    await this.recordRunOutcome(input, res, runId, cancelled)
  }

  /** Persist the run's state transition after a turn settles. */
  private async recordRunOutcome(
    input: RunAgentInput,
    res: AgentStackFrame,
    runId: string | null | undefined,
    cancelled: boolean,
  ): Promise<void> {
    const store = this.appContainer.runsStore
    if (!store) return
    const record = runId ? await store.getRun(runId) : await store.latestRunForSession(input.runId)
    if (!record || isTerminalRunState(record.state)) return

    if (res.status === 'suspended') {
      if (record.state !== 'blocked') {
        await store.transitionRun(record.runId, 'blocked', { waitingFor: 'permission' })
        for (const approval of res.pending_approvals.filter(ap => ap.approval_status.approval === 'pending')) {
          await safeAppendEvent(this.appContainer.eventStore, record.runId, 'approval_requested', {
            toolCallId: approval.tool_call.id,
            toolName: (approval.tool_call as { function?: { name?: string } }).function?.name,
            description: approval.description,
          })
        }
      }
      return
    }

    const terminalState = cancelled ? 'stopped' : res.status === 'completed' ? 'done' : 'failed'
    const result = this.buildResultRecord(res, terminalState)
    if (terminalState === 'failed') {
      await safeAppendEvent(this.appContainer.eventStore, record.runId, 'error', {
        message: result.result ?? 'Run failed',
        code: result.subtype,
      })
    }
    await store.transitionRun(record.runId, terminalState, { result, numTurns: result.numTurns })

    const status: RunStatus = terminalState === 'done'
      ? { state: 'done', result }
      : terminalState === 'stopped'
        ? { state: 'stopped', result }
        : { state: 'failed', error: result.result ?? undefined, result }
    await safeAppendEvent(this.appContainer.eventStore, record.runId, 'run_finished', { status, result })
  }

  /** The result record written when a run reaches a terminal state. */
  private buildResultRecord(
    res: AgentStackFrame,
    state: 'done' | 'failed' | 'stopped',
  ): CliResultRecord {
    const assistantMessages = res.history.filter((m) => m.role === 'assistant')
    const lastAssistant = assistantMessages[assistantMessages.length - 1]
    const text = lastAssistant ? messageText(lastAssistant) : ''
    const resultText: string | null = text.length > 0 ? text : null

    return {
      subtype: state === 'done' ? 'success' : state === 'stopped' ? 'error_cancelled' : 'error_during_execution',
      isError: state === 'failed',
      result: resultText,
      stopReason: state === 'done' ? 'end_turn' : state === 'stopped' ? 'cancelled' : 'error',
      numTurns: assistantMessages.length,
      usage: {},
    }
  }

  /** Emit run_started for a freshly created run record. */
  private async emitRunStarted(input: RunAgentInput, runId: string, sessionId: string): Promise<void> {
    await safeAppendEvent(this.appContainer.eventStore, runId, 'run_started', {
      agentId: input.agentId,
      sessionId,
    })
  }

  /** Create the run row for a fresh execution, or resume the blocked one. */
  private async ensureRunRecord(input: RunAgentInput): Promise<string | null> {
    const store = this.appContainer.runsStore
    if (!store) return null

    // A caller that already created the row (POST /v1/runs) hands us its id:
    // use it as-is and announce the run.
    if (input.runRecordId) {
      const existing = await store.getRun(input.runRecordId)
      if (existing) {
        await this.emitRunStarted(input, existing.runId, existing.sessionId)
        return existing.runId
      }
    }

    // Existing history is keyed by the conversation id, which is the runId the
    // UI sends on every turn; each execution gets its own `runs` row.
    const sessionId = input.runId
    const latest = await store.latestRunForSession(sessionId)
    if (latest && latest.state === 'blocked') {
      await store.transitionRun(latest.runId, 'working')
      return latest.runId
    }

    const runId = randomUUIDv7()
    await store.createRun({
      runId,
      sessionId,
      agentId: input.agentId,
      source: input.source ?? (input.headless ? 'cli' : 'ui'),
    })
    await this.emitRunStarted(input, runId, sessionId)
    return runId
  }

  /** Main entry point to sort and route depending if we are resuming or not */
  async executeAgent(input: RunAgentInput) {
    const runId = await this.ensureRunRecord(input)
    if (runId) input.runRecordId = runId

    this.appContainer.eventManager[input.runId].push({
      AgentId: input.agentId,
      type: EventType.RUN_STARTED,
      threadId: input.threadId,
      runId: input.runId,
    })

    const existing_checkpoint = await this.appContainer.frameCRUD.getByRunId(input.runId)

    let output_frame: AgentStackFrame

    if (Object.keys(existing_checkpoint).length !== 0) {
      output_frame = await this.resume(input)
    } else {
      output_frame = await this.startNewExecution(input)
    }
    await this.EndingEventHandler(input, output_frame, runId)
    return output_frame
  }

  /** Start a new execution for the agent */
  private async startNewExecution(input: RunAgentInput) {
    if (!input.message) { throw new Error('We are trying to start a new execution but a message is missing from the input') }
    const start = new VirtualFileSystem(this.appContainer.initConfig.podletDir, input.runId)
    // Attachment rendering depends on what the agent's model can actually take
    // in, so the model is resolved to its capabilities before the first turn.
    const caps = modelCapabilities(
      this.appContainer,
      this.appContainer.agentManager.agents[input.agentId]?.model,
    )
    const blocks = await start.generateContentBlock(input.attachmentIds ?? [], input.message, caps)

    const frame = await this.initFrame(input.agentId, blocks, input.runId)
    const context: ExecutionContext = {
      input: { ...input, message: blocks },
      frame: frame,
      currentState: AgentState.INITIALIZING,
      maxIterations: DEFAULT_MAX_ITERATIONS,
    }
    const loop = new AgentChatLoop(context, this.appContainer, input.agentId)
    const res = await loop.execute()

    return res
  }

  private async resume(input: RunAgentInput) {
    if (!input.decision) {
      throw new Error('we are trying to resume but without any decision, it shouldnt happen');
    }

    const getPausedFrames = await this.appContainer.frameCRUD.getByStatus(input.runId, "suspended");
    for (const frame of getPausedFrames) {
      const resolved = this.applyDecisionToFrame(frame, input.decision);
      await this.appContainer.frameCRUD.update(frame.frame_id, {
        pending_approvals: frame.pending_approvals
      });
      for (const entry of resolved) {
        await safeAppendEvent(this.appContainer.eventStore, input.runRecordId, 'approval_resolved', {
          toolCallId: entry.toolCallId,
          decision: entry.decision,
          source: 'ui',
        });
      }
    }
    const res = await this.restartLeaves(input);
    return res
  }

  async restartLeaves(input: RunAgentInput): Promise<AgentStackFrame> {
    const frameexec: Promise<AgentStackFrame>[] = [];
    const leaves = await this.appContainer.frameCRUD.getLeafFrames(input.runId);

    if (leaves.length === 0) {
      throw new Error("No leaf frames found for runId: " + input.runId);
    }

    for (const leaf of leaves) {
      const context: ExecutionContext = {
        input: input,
        frame: leaf,
        currentState: AgentState.INITIALIZING,
        maxIterations: DEFAULT_MAX_ITERATIONS,
      };
      const loop = new AgentChatLoop(context, this.appContainer, leaf.agent_id);
      frameexec.push(loop.execute());
      await this.appContainer.frameCRUD.delete(leaf.frame_id);
    }

    const output_leaves = await Promise.all(frameexec);

    for (const ol of output_leaves) {
      if (detectnewleaf(ol) || !ol.parent_frame_id) {
        return ol;
      }

      const parent_frame = await this.appContainer.frameCRUD.getById(ol.parent_frame_id);
      if (!ol.answering_tool_call_id) {
        throw new Error('Since it has a parent frame it should have also a answering tool call id');
      }

      const tool_msg: LiteLLMMessage = {
        role: "tool",
        tool_call_id: ol.answering_tool_call_id,
        content: JSON.stringify(ol.history[ol.history.length - 1].content),
      };

      if (!parent_frame) throw new Error('parent frame not found in db');

      await this.appContainer.frameCRUD.update(parent_frame.frame_id, {
        history: [...parent_frame.history, tool_msg]
      });
    }

    return await this.restartLeaves(input);
  }
  /** Apply decision to the frame */
  private applyDecisionToFrame(
    frame: AgentStackFrame,
    decisions: Record<string, UserDecision>
  ): { toolCallId: string; decision: 'approved' | 'rejected' }[] {
    /** No reference to the parameters of the class but we mutate directly the object
      * provided in parameter 
    */
    const resolved: { toolCallId: string; decision: 'approved' | 'rejected' }[] = [];
    for (const approval of frame.pending_approvals) {
      const decision = decisions[approval.tool_call.id]
      if (decision) {
        approval.approval_status.approval = decision.approved ? 'approved' : 'rejected';
        if (approval.approval_status.approval === 'rejected') {
          approval.approval_status.feedback = decision.feedback;
        }
        resolved.push({
          toolCallId: approval.tool_call.id,
          decision: approval.approval_status.approval,
        });
      }
    }
    return resolved;
  }
}
