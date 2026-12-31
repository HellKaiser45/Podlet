import { ChatCompletionTool, ChatCompletionToolMessageParam } from 'openai/resources/index'
import { AgentChatLoop } from './../agent-loop/chat-loop'
import {
  AgentState,
  AgentStackFrame,
  AgentToolSuspended,
  DEFAULT_MAX_ITERATIONS,
  ExecutionContext,
  LiteLLMMessage,
  RunAgentInput,
  isAssistantWithToolCalls,
} from '../types'
import AppContainer from '../runtime';
import { ASK_PARENT_TOOL_NAME } from './core/core_tools';
import { DelegationMemoryError, type ParkedConversation } from '../agent-loop/delegation-memory';
import { EventType } from '@ag-ui/core';

/**
 * The `needs_input` tool result a parent receives when its child ended its turn
 * with an `ask_parent` call. It is a NORMAL tool result: the parent's loop keeps
 * going, and the parent replies by calling the same agent tool again with
 * `answer` (and, when several conversations are open, `conversation`).
 */
export function needsInputPayload(handle: string, question: string) {
  return {
    status: 'needs_input' as const,
    conversation: handle,
    question,
    how_to_reply: `call this tool again with answer=<your reply> and conversation=${handle} — do not repeat the task`,
  }
}

/**
 * Id of the `ask_parent` call a parked history ends on: the parent's answer is
 * appended as that call's tool result, so that it is the child's history — not
 * a new message — that carries the reply back. The assistant message that
 * asked is the last assistant message with tool calls, and `ask_parent` is
 * required to be its sole call (see `askParent` in the chat loop).
 */
export function pendingAskParentCallId(history: LiteLLMMessage[]): string | undefined {
  for (let i = history.length - 1; i >= 0; i--) {
    const message = history[i]
    if (!isAssistantWithToolCalls(message)) continue
    const ask = [...message.tool_calls].reverse().find(call => call.type === 'function' && call.function?.name === ASK_PARENT_TOOL_NAME)
    if (!ask) return undefined
    // The reply becomes the tool result of THAT call, so the call must still be
    // unanswered: a finished conversation's ask_parent call already got its
    // result, and answering it again would duplicate a tool result the
    // provider refuses.
    const alreadyAnswered = history
      .slice(i + 1)
      .some(m => m.role === 'tool' && (m as { tool_call_id?: string }).tool_call_id === ask.id)
    return alreadyAnswered ? undefined : ask.id
  }
  return undefined
}

export class AgentToolManager {
  private container: AppContainer

  constructor(container: AppContainer) {
    this.container = container
  }

  async getAgentAsToolDefinition(agentIds: string[]): Promise<ChatCompletionTool[]> {
    const tools: ChatCompletionTool[] = [];
    for (const agentId of agentIds) {
      const agent = this.container.agentManager.agents[agentId]
      // A generator child only accepts `references` when it renders an image or
      // a video: a speech agent has no image input at all.
      const kind = agent ? this.container.modelManager.load(agent.model)?.kind : undefined
      const isMediaGenerator = kind === 'image' || kind === 'video'

      const properties: Record<string, any> = {
        task: { type: "string", description: "Task to delegate to the agent explained clearly in natural language and given with necessary piecies of context. Send it ONLY to start a new delegation — never re-send it when you are just answering a question from this agent." },
        answer: {
          type: "string",
          description: "Your reply to a question this agent asked you: its result came back with status \"needs_input\". Send the answer ONLY — the agent still has its whole conversation, so do not repeat the task or add context it already has."
        },
        conversation: {
          type: "string",
          description: "Handle of the conversation you are answering (e.g. \"d1\"), taken from the needs_input result of an earlier call to this tool. Omit it when only one conversation with this agent is open."
        },
        previous_action_summary: {
          type: "string",
          description: "Brief summary of what happened in the previous step (e.g., 'Created folder X')."
        },
        workspace_path: {
          type: "string",
          description: "The current working directory where operations should happen."
        },
        relevant_files: {
          type: "array",
          items: { type: "string" },
          description: "List of file paths created or discussed so far."
        },
      }

      if (isMediaGenerator) {
        properties.references = {
          type: "array",
          items: { type: "string" },
          description: "Virtual paths (e.g. artifacts/generated/image-abc.png) of images in the workspace that the agent should use as input (for image editing or image-to-video). Only paths that exist are used."
        }
      }

      if (kind === 'video') {
        properties.seconds = {
          type: "integer",
          description: "Clip length in whole seconds. Only for video. Omit to use the agent's default."
        }
        properties.size = {
          type: "string",
          description: "Frame or image size, e.g. 1280x720 or 1024x1024. Omit for the default."
        }
      } else if (kind === 'image') {
        properties.size = {
          type: "string",
          description: "Frame or image size, e.g. 1280x720 or 1024x1024. Omit for the default."
        }
        properties.count = {
          type: "integer",
          description: "Number of images to generate. Only for image. Omit for the default."
        }
      } else if (kind === 'speech') {
        properties.voice = {
          type: "string",
          description: "Voice identifier for speech. Omit for the default."
        }
      }

      tools.push({
        type: "function",
        function: {
          name: `agent_${agentId}`,
          description: `EXECUTE task via ${agentId}. Use this tool to command the ${agentId} to perform work. If the agent asks you a question (the result comes back with status "needs_input"), call this tool again with answer=<your reply> and conversation=<handle> — the agent keeps its conversation, so do not repeat the task. Description: ${agent.agentDescription}`,
          parameters: {
            type: "object",
            properties,
            // No `required`: a call carries either `task` (a new delegation) or
            // `answer` (a reply to a pending question). An `anyOf` would say the
            // same thing, but some OpenAI-compatible providers reject it, so the
            // either/or rule is enforced at runtime in `execute()` instead.
          },
        }
      })
    }
    return tools;
  }

  isAgentTool(toolname: string): boolean {
    return toolname.startsWith("agent_")
  }

  /** A plain tool error result: the parent's loop keeps going and can react to it. */
  private toolError(toolCallId: string, message: string): ChatCompletionToolMessageParam {
    return {
      role: "tool",
      tool_call_id: toolCallId,
      content: JSON.stringify({ error: message }),
    }
  }

  async execute(
    toolName: string,
    toolCallId: string,
    args: Record<string, unknown>,
    parentFrameid: string,
    runId: string,
    threadId: string
  ): Promise<ChatCompletionToolMessageParam> {

    const agentId = toolName.replace("agent_", "");

    const answer = typeof args.answer === 'string' ? args.answer : undefined;
    const conversation = typeof args.conversation === 'string' && args.conversation.trim().length > 0
      ? args.conversation.trim()
      : undefined;

    // A reply to a question the child asked. The conversation is taken from the
    // registry and resumed exactly where it stopped: the task is never re-sent.
    if (answer !== undefined) {
      if (answer.trim().length === 0) {
        return this.toolError(
          toolCallId,
          `agent_${agentId}: "answer" must be a non-empty reply to the question the agent asked.`,
        );
      }
      return this.answerQuestion({ agentId, toolCallId, answer, conversation, parentFrameid, runId, threadId });
    }

    // A handle without an answer would be a fresh delegation that silently drops
    // the conversation it names — refuse it instead of guessing.
    if (conversation !== undefined) {
      return this.toolError(
        toolCallId,
        `agent_${agentId}: "conversation":"${conversation}" was given without an "answer" — pass answer=<your reply> to reply to that conversation, or start a new delegation with task.`,
      );
    }

    const task = typeof args.task === 'string' && args.task.trim().length > 0 ? args.task : undefined;
    if (task === undefined) {
      return this.toolError(
        toolCallId,
        `agent_${agentId} needs either "task" (start a new delegation) or "answer" (reply to a question the agent asked you) — neither was given.`,
      );
    }

    // A generator sub-agent gets the clean task text as its prompt; a chat
    // sub-agent gets it without JSON quoting. It is now always a string: the
    // runtime validation above rejects everything else.
    const userContent = task

    // Images the parent names for a generator child (image editing /
    // image-to-video). Only strings survive; existence is checked downstream.
    const references = Array.isArray(args.references)
      ? args.references.filter((ref): ref is string => typeof ref === 'string')
      : [];

    // Per-call generation overrides the parent may pass to a generator child.
    // Only well-typed values survive; the child resolves them against the
    // agent's own defaults downstream.
    const generation: NonNullable<RunAgentInput['generation']> = {};
    const size = typeof args.size === 'string' && args.size.trim().length > 0 ? args.size : null;
    if (size !== null) generation.size = size;
    const seconds = typeof args.seconds === 'number' && Number.isFinite(args.seconds) ? args.seconds : null;
    if (seconds !== null) generation.seconds = seconds;
    const count = typeof args.count === 'number' && Number.isFinite(args.count) ? args.count : null;
    if (count !== null) generation.count = count;
    const voice = typeof args.voice === 'string' && args.voice.trim().length > 0 ? args.voice : null;
    if (voice !== null) generation.voice = voice;
    const hasGeneration = Object.keys(generation).length > 0;

    const childFrame: AgentStackFrame = {
      frame_id: crypto.randomUUID(),
      parent_frame_id: parentFrameid,
      answering_tool_call_id: toolCallId,
      agent_id: agentId,
      history: [{ role: "user", content: userContent }],
      pending_approvals: [],
      status: "running",
    }

    const runagent: RunAgentInput = {
      message: { role: "user", content: userContent },
      runId: runId,
      threadId: threadId,
      agentId: agentId,
      ...(references.length > 0 ? { references } : {}),
      ...(hasGeneration ? { generation } : {}),
    }

    return this.runChild({ agentId, toolCallId, frame: childFrame, runagent });
  }

  /**
   * The parent answered a question: take the parked conversation, append the
   * answer as the tool result of the child's own `ask_parent` call, and run a
   * new loop over the SAME frame from CALLING_LLM. The child's history — task,
   * tool calls, everything it worked out — travels with it.
   *
   * Every failure here is a tool error the parent can read and act on: never a
   * throw that kills the parent's turn, and never a silent fresh start.
   */
  private async answerQuestion(options: {
    agentId: string
    toolCallId: string
    answer: string
    conversation?: string
    parentFrameid: string
    runId: string
    threadId: string
  }): Promise<ChatCompletionToolMessageParam> {
    const { agentId, toolCallId, answer, conversation, parentFrameid, runId, threadId } = options;
    const memory = this.container.delegationMemory;

    let slot: ParkedConversation;
    try {
      // A handle may be omitted only when exactly one conversation is open; two
      // or more is refused with the handles and their question excerpts.
      slot = memory.take(parentFrameid, conversation, { agentId });
    } catch (err) {
      if (err instanceof DelegationMemoryError) {
        return this.toolError(toolCallId, `agent_${agentId}: ${err.message}`);
      }
      throw err;
    }

    const childFrame = slot.frame;
    // What the child is waiting for is visible in the parked history: an
    // unanswered ask_parent call (the common case) gets the reply as its TOOL
    // RESULT, so no tool_call is left dangling; a conversation that already
    // finished has nothing pending, so the reply is simply the next user message
    // (a second tool result for the same call id is refused by providers).
    const askCallId = pendingAskParentCallId(childFrame.history);

    if (askCallId !== undefined) {
      childFrame.history.push({ role: "tool", tool_call_id: askCallId, content: answer });
      // The streamed transcript shows the exchange: the ask_parent call the child
      // left dangling gets its result as soon as the parent's reply arrives.
      this.emitAskParentResult(agentId, runId, askCallId, answer);
    } else {
      childFrame.history.push({ role: "user", content: answer });
    }

    // The frame is running again under this call: a later approval suspension of
    // this child must report its result to the call the parent is waiting on now.
    childFrame.status = "running";
    childFrame.answering_tool_call_id = toolCallId;
    delete childFrame.pending_question;

    const runagent: RunAgentInput = {
      // Not the task: only the reply, and it is already in the history as the
      // tool result above. Nothing about the original task is re-sent.
      message: { role: "user", content: answer },
      runId,
      threadId,
      agentId,
    };

    return this.runChild({ agentId, toolCallId, frame: childFrame, runagent, slot, resumed: true });
  }

  /**
   * Run one child loop over `frame` and turn where it ends into the parent's
   * tool result. Shared by a fresh 0-shot delegation and by the resumption of a
   * parked conversation — the child is the same child, only `history` differs.
   */
  private async runChild(options: {
    agentId: string
    toolCallId: string
    frame: AgentStackFrame
    runagent: RunAgentInput
    /** Present when the frame was resumed from a parked conversation. */
    slot?: ParkedConversation
    /** True when starting from CALLING_LLM (a resumed conversation). */
    resumed?: boolean
  }): Promise<ChatCompletionToolMessageParam> {
    const { agentId, toolCallId, frame, runagent, slot, resumed } = options;

    const context: ExecutionContext = {
      input: runagent,
      frame,
      currentState: resumed ? AgentState.CALLING_LLM : AgentState.INITIALIZING,
      maxIterations: DEFAULT_MAX_ITERATIONS,
    }

    const loop = new AgentChatLoop(context, this.container, agentId)

    try {
      const result = await loop.execute()

      if (result.status === "suspended" && result.pending_question) {
        // The child asked its parent a question. The frame is parked in memory
        // (never written to the db) and the parent gets a handle it can answer.
        // This is a normal tool result: the parent's loop keeps going.
        const question = result.pending_question.question;
        const parked = slot
          ? this.container.delegationMemory.repark(result, question)
          : this.container.delegationMemory.park(result, question, {
              runId: runagent.runId,
              questionToolCallId: pendingAskParentCallId(result.history),
            });
        return {
          role: "tool",
          tool_call_id: toolCallId,
          content: JSON.stringify(needsInputPayload(parked.handle, parked.question)),
        }
      }

      if (result.status === "completed") {
        // A finished child keeps its conversation open for the rest of the turn
        // so the parent can follow up without restating the task. A 0-shot child
        // that never asked has no slot, and `markCompleted` is then a no-op.
        this.container.delegationMemory.markCompleted(result);
        const finalMessage = result.history[result.history.length - 1];
        return {
          role: "tool",
          tool_call_id: toolCallId,
          // Pass the subagent's final text through verbatim: JSON.stringify
          // wraps it in quotes and escapes its newlines, so the parent model
          // has to un-escape the report before reading it. Non-string content
          // (null / content parts) is still serialized.
          content: typeof finalMessage.content === "string"
            ? finalMessage.content
            : JSON.stringify(finalMessage.content),
        }
      }

      if (result.status === "suspended") {
        // Human approval: the child frame is persisted by the loop and resumed
        // by the orchestrator from the db, never through the conversation
        // handle, so the handle must not stay open (nor in flight).
        if (slot) this.container.delegationMemory.close(frame.frame_id, 'child suspended for human approval');
        throw new AgentToolSuspended(frame.frame_id, frame.agent_id)
      }

      // 'error' (or a 'running' leaf, which is a loop bug): the child is gone.
      if (slot) this.container.delegationMemory.close(frame.frame_id, `child ended ${result.status}`);
      throw new Error(`Unexpected error in agent tool execution: ${result.status}`)
    } catch (err) {
      if (err instanceof AgentToolSuspended) throw err;
      if (slot) {
        this.container.delegationMemory.close(frame.frame_id, err instanceof Error ? err.message : String(err));
      }
      return {
        role: "tool" as const,
        tool_call_id: toolCallId,
        content: JSON.stringify({ error: `Subagent '${agentId}' failed: ${err instanceof Error ? err.message : String(err)}` }),
      };
    }
  }

  /**
   * Emit the TOOL_CALL_RESULT for the `ask_parent` call the resumed child left
   * unanswered, so the streamed transcript shows the exchange. Best-effort: a
   * dropped SSE connection must not cost the parent its answer.
   */
  private emitAskParentResult(agentId: string, runId: string, askCallId: string, answer: string): void {
    const stream = this.container.eventManager?.[runId];
    if (!stream) return;
    try {
      stream.push({
        AgentId: agentId,
        type: EventType.TOOL_CALL_RESULT,
        messageId: crypto.randomUUID(),
        toolCallId: askCallId,
        role: 'tool',
        content: answer,
      } as any);
    } catch (err) {
      console.error('[AgentToolManager] failed to emit the resumed ask_parent result:', err);
    }
  }
}
