import { MessageAccumulator } from "../agent_client";
import { AgentStackFrame, Agent, ExecutionContext, AgentState, AgentToolSuspended, ParentQuestionPending, LiteLLMMessage, isAssistantWithToolCalls, CustomBaseEvent } from "../types";
import { ChatCompletionMessageToolCall } from "openai/resources/index";
import { ASK_PARENT_TOOL_NAME, CoreToolsManager } from "../tools/core/core_tools";
import AppContainer from "../runtime";
import { EventType } from "@ag-ui/core";
import { randomUUIDv7 } from "bun";
import { VirtualFileSystem } from "../system/sandbox";
import { runGeneration } from "./generation-runner";
import { safeAppendEvent, type CliEventPayload } from "../cli/event-store";
import type { CliEvent } from "@podlet/types";

/** The single wording of a user-initiated stop, shared by every path below. */
const CANCELLED_MESSAGE = 'Run cancelled by the user';

export class AgentChatLoop {
  private context: ExecutionContext;
  private agentDef: Agent;
  private coreToolsManager;
  private appContainer: AppContainer;
  private vfs: VirtualFileSystem

  /**
   * Safely emit an event to the event stream.
   * Handles cases where the SSE connection dropped and eventManager entry was cleaned up.
   */
  private emit(event: CustomBaseEvent): void {
    const stream = this.appContainer.eventManager[this.context.input.runId];
    if (!stream) {
      console.warn('[chat-loop] emit: eventManager entry gone for runId', this.context.input.runId, '- dropping event:', event.type);
      return;
    }
    stream.push(event);
  }

  /**
   * Emit a durable CliEvent for the run record. A no-op when the orchestrator
   * did not attach a run record id, and never throws.
   */
  private async emitCli<T extends CliEvent['type']>(type: T, payload: CliEventPayload<T>): Promise<void> {
    await safeAppendEvent(this.appContainer.eventStore, this.context.input.runRecordId, type, payload);
  }

  /**
   * The run's cancel signal. The route keeps the eventManager entry until the
   * run is terminal, so it is readable for the whole life of the run; a missing
   * entry simply means there is nothing that can be cancelled.
   */
  private runSignal(): AbortSignal | undefined {
    return this.appContainer.eventManager[this.context.input.runId]?.signal;
  }

  /**
   * Terminal, user-initiated stop. No RUN_ERROR: the UI renders RUN_ERROR as a
   * red failure banner, and the user stopping the run is not a failure.
   */
  private cancelRun(): void {
    this.context.error = CANCELLED_MESSAGE;
    this.emit({
      AgentId: this.agentDef.agentId,
      type: EventType.CUSTOM,
      name: 'RUN_CANCELLED',
      data: { message: CANCELLED_MESSAGE },
    } as CustomBaseEvent);
    this.transitionTo(AgentState.FAILED);
  }

  constructor(
    ex: ExecutionContext,
    appcontainer: AppContainer,
    agentId: string,
  ) {
    this.appContainer = appcontainer
    this.agentDef = this.appContainer.agentManager.agents[agentId]
    this.context = ex
    this.vfs = new VirtualFileSystem(this.appContainer.initConfig.podletDir, this.context.input.runId, { skillManager: this.appContainer.skillManager, skills: this.agentDef.skills })
    this.coreToolsManager = new CoreToolsManager(this.vfs)
  }

  async execute(): Promise<AgentStackFrame> {
    let iterations = 0;

    while (iterations < this.context.maxIterations) {
      // Checked before the LLM is called, so a cancel never lands in the middle
      // of a turn: every tool result of the previous iteration is already in
      // history and the transcript stays a valid conversation.
      if (this.runSignal()?.aborted) {
        // callLLM's catch already emitted RUN_CANCELLED and moved to FAILED; emitting again would double the event.
        if (this.context.currentState !== AgentState.FAILED) {
          this.cancelRun();
        }
        // Returning here skips the FAILED case below, so the frame is marked
        // exactly where that case would have marked it.
        this.context.frame.status = "error";
        return this.context.frame;
      }

      switch (this.context.currentState) {
        case AgentState.INITIALIZING: {
          // Create runs/<runId>/(artifacts, workspace -> global, skills -> assigned)
          // before any tool or shell command runs in it.
          await this.vfs.ensureRunRoot()
          await Promise.all((this.agentDef.mcps || []).map(mcp => this.appContainer.mcpManager.startserver(mcp)))
          if (this.context.frame.pending_approvals && this.context.frame.pending_approvals.length > 0) {
            this.transitionTo(AgentState.EXECUTING_TOOLS)
          } else {
            this.transitionTo(AgentState.CALLING_LLM);
          }
          break;
        }
        case AgentState.CALLING_LLM: {
          await this.callLLM();
          break;
        }
        case AgentState.EXECUTING_TOOLS:
          await this.ToolsNode()
          break;
        case AgentState.AWAITING_APPROVAL:
          this.emit({
            AgentId: this.agentDef.agentId,
            type: "CUSTOM" as any,
            name: "AWAITING_APPROVAL",
            data: {
              pending_approvals: this.context.frame.pending_approvals.filter(
                ap => ap.approval_status.approval === "pending"
              )
            }
          } as any)

          this.context.frame.status = "suspended";
          await this.appContainer.frameCRUD.create(this.context.frame, this.context.input.runId);
          return this.context.frame;
        case AgentState.AWAITING_PARENT: {
          // A subagent asked its parent a question. The frame goes back to the
          // delegation manager, which parks it in memory: NO frame row is
          // written. Only the human-approval suspension above persists a frame.
          this.context.frame.status = "suspended";
          return this.context.frame;
        }
        case AgentState.COMPLETED:
          this.context.frame.status = "completed";
          return this.context.frame;
        case AgentState.FAILED:
          this.context.frame.status = "error";
          return this.context.frame;
      }
      iterations++;
    }

    console.error('[chat-loop] Max iterations reached');
    this.emit({
      AgentId: this.agentDef.agentId,
      type: EventType.RUN_ERROR,
      message: `Max iterations (${this.context.maxIterations}) reached`
    });
    this.context.frame.status = "error";
    return this.context.frame;
  }

  private transitionTo(newState: AgentState) {
    this.emit({
      AgentId: this.agentDef.agentId,
      type: EventType.STEP_FINISHED,
      stepName: this.context.currentState
    })
    this.context.currentState = newState;
    this.emit({
      AgentId: this.agentDef.agentId,
      type: EventType.STEP_STARTED,
      stepName: newState
    })
  }


  private async callLLM() {
    // A generator model (image / video / speech) does not stream chat tokens:
    // one media file is rendered for this turn and the loop finishes with it.
    if (this.appContainer.modelManager.load(this.agentDef.model)?.kind) {
      await runGeneration({
        container: this.appContainer,
        agentDef: this.agentDef,
        context: this.context,
        vfs: this.vfs,
        emit: (event) => this.emit(event),
        transition: (state) => this.transitionTo(state),
      });
      return;
    }

    // Silence watchdog: while the model produces nothing the browser is told
    // how long it has been silent, so the UI can show "Waiting for the model,
    // 0:07" instead of a blank screen. The clock starts with the call, every
    // output chunk resets it, and the signal is closed exactly once when output
    // resumes or the call ends (see the finally below).
    const SILENCE_AFTER_MS = 5000;
    const SILENCE_REPEAT_MS = 1000;
    let silenceStart = Date.now();
    let waitingActive = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const endWaiting = () => {
      if (!waitingActive) return;
      waitingActive = false;
      this.emit({
        AgentId: this.agentDef.agentId,
        type: "CUSTOM" as any,
        name: "LLM_WAITING",
        data: { waiting: false },
      } as any)
    }
    const schedule = (delay: number) => {
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        waitingActive = true;
        this.emit({
          AgentId: this.agentDef.agentId,
          type: "CUSTOM" as any,
          name: "LLM_WAITING",
          data: { waiting: true, elapsedMs: Date.now() - silenceStart },
        } as any)
        schedule(SILENCE_REPEAT_MS);
      }, delay);
    }
    schedule(SILENCE_AFTER_MS);

    // Declared outside the try: an aborted stream throws, and the partial text
    // accumulated so far is what the cancel path below saves into history.
    const accu = new MessageAccumulator();

    try {
      let terminalFinishReason: "stop" | "tool_calls" | null = null;

      const messageId = randomUUIDv7()

      // Reasoning is streamed as its own message so the UI is not blank while the
      // model thinks. One thinking message per LLM call: it starts lazily at the
      // first reasoning delta and is closed exactly once, on the first answer or
      // tool-call delta or when the stream ends.
      let thinkingMessageId: string | null = null;
      let thinkingEnded = false;
      const endThinking = () => {
        if (thinkingMessageId === null || thinkingEnded) return;
        thinkingEnded = true;
        this.emit({
          AgentId: this.agentDef.agentId,
          type: EventType.THINKING_TEXT_MESSAGE_END,
          messageId: thinkingMessageId,
        } as any)
      }

      // The advertised tool list is per-caller: a subagent (a frame with a
      // parent_frame_id) is offered ask_parent, a top-level agent is not.
      const chatOptions = { isSubagent: !!this.context.frame.parent_frame_id };
      for await (const choice of this.appContainer.agentClient.chatStream(this.agentDef.agentId, this.context.frame.history, this.vfs, this.runSignal(), chatOptions)) {
        if (!choice.choices || choice.choices.length === 0) continue;

        const chunk = choice.choices[0];

        // Reasoning sources: litellm's reasoning_content plus Anthropic-style
        // thinking_blocks. Empty strings carry nothing and are skipped.
        const reasoningDeltas: string[] = [];
        if (typeof chunk.delta.reasoning_content === "string" && chunk.delta.reasoning_content.length > 0) {
          reasoningDeltas.push(chunk.delta.reasoning_content);
        }
        for (const block of chunk.delta.thinking_blocks ?? []) {
          if (typeof block?.thinking === "string" && block.thinking.length > 0) {
            reasoningDeltas.push(block.thinking);
          }
        }

        const hasAnswerDelta =
          (typeof chunk.delta.content === "string" && chunk.delta.content.length > 0) ||
          (Array.isArray(chunk.delta.tool_calls) && chunk.delta.tool_calls.length > 0);

        // Any chunk that actually carries output restarts the silence clock and
        // closes an open waiting signal (before its content is emitted).
        if (reasoningDeltas.length > 0 || hasAnswerDelta) {
          silenceStart = Date.now();
          endWaiting();
          schedule(SILENCE_AFTER_MS);
        }

        for (const reasoningDelta of reasoningDeltas) {
          if (thinkingMessageId === null) {
            thinkingMessageId = randomUUIDv7();
            this.emit({
              AgentId: this.agentDef.agentId,
              type: EventType.THINKING_TEXT_MESSAGE_START,
              messageId: thinkingMessageId,
            } as any)
          }
          this.emit({
            AgentId: this.agentDef.agentId,
            type: EventType.THINKING_TEXT_MESSAGE_CONTENT,
            messageId: thinkingMessageId,
            delta: reasoningDelta,
          } as any)
        }

        if (hasAnswerDelta) endThinking();

        this.emit({
          AgentId: this.agentDef.agentId,
          type: EventType.TEXT_MESSAGE_CHUNK,
          message_id: messageId,
          role: 'assistant',
          delta: chunk.delta.content ?? undefined
        })
        if (typeof chunk.delta.content === 'string' && chunk.delta.content.length > 0) {
          await this.emitCli('message_delta', { messageId, delta: chunk.delta.content });
        }
        accu.constructMessage(chunk.delta)

        switch (chunk.finish_reason) {
          case null:
          case undefined:
            continue;

          case "tool_calls":
          case "stop":
            // Some streaming implementations can emit additional chunks after
            // the first non-null finish_reason. Keep consuming the stream and
            // validate the final non-null finish_reason when the stream closes.
            terminalFinishReason = chunk.finish_reason;
            break;

          case "length": {
            const errMsg = `Response truncated: the model/provider ended generation with finish_reason="length". The incomplete response was rejected.`;
            console.error(`[chat-loop] ${errMsg}`);
            this.context.error = errMsg;
            this.emit({
              AgentId: this.agentDef.agentId,
              type: EventType.RUN_ERROR,
              message: errMsg,
            });
            this.transitionTo(AgentState.FAILED);
            return;
          }

          case "content_filter": {
            const errMsg = `Response blocked by the provider's content filter (finish_reason="content_filter").`;
            console.error(`[chat-loop] ${errMsg}`);
            this.context.error = errMsg;
            this.emit({
              AgentId: this.agentDef.agentId,
              type: EventType.RUN_ERROR,
              message: errMsg,
            });
            this.transitionTo(AgentState.FAILED);
            return;
          }

          default: {
            const errMsg = `LLM response was not completed successfully (finish_reason="${String(chunk.finish_reason)}"). The response was rejected.`;
            console.error(`[chat-loop] ${errMsg}`);
            this.context.error = errMsg;
            this.emit({
              AgentId: this.agentDef.agentId,
              type: EventType.RUN_ERROR,
              message: errMsg,
            });
            this.transitionTo(AgentState.FAILED);
            return;
          }
        }
      }

      endThinking();

      const terminalMessage = accu.buildMessage();

      // The presence of accumulated tool_calls -- not finish_reason -- decides
      // whether tools are executed. finish_reason is informational only: some
      // OpenAI-compatible proxies (GLM/DeepSeek-style) emit tool_calls in the
      // delta but report finish_reason="stop", and a few omit finish_reason
      // entirely. Rejecting such a stream would silently drop the tool calls
      // and send the model straight back into the same call.
      const hasToolCalls = isAssistantWithToolCalls(terminalMessage);

      if (terminalFinishReason === null && !hasToolCalls) {
        throw new Error(
          "LLM stream ended without a valid terminal finish_reason. The response was rejected."
        );
      }

      if (terminalFinishReason === null) {
        console.warn(
          "[chat-loop] stream ended without a terminal finish_reason but tool_calls were accumulated -- executing them anyway"
        );
      }

      // Never persist malformed tool-call arguments into history: some
      // providers validate the JSON of every tool_calls[].function.arguments
      // entry in the history and reject the whole request on invalid JSON.
      // Replace invalid payloads with a valid-JSON marker; executeTools
      // translates the marker into an explicit retry error for the model.
      if (isAssistantWithToolCalls(terminalMessage)) {
        for (const tc of terminalMessage.tool_calls) {
          if (tc.type !== "function" || !tc.function?.arguments) continue;
          try {
            JSON.parse(tc.function.arguments);
          } catch {
            console.warn(
              `[chat-loop] Malformed JSON in tool '${tc.function?.name}' arguments — replacing with _malformed_json marker`
            );
            tc.function.arguments = JSON.stringify({ _malformed_json: true });
          }
        }
      }

      this.context.frame.history.push(terminalMessage);

      if (hasToolCalls) {
        this.transitionTo(AgentState.EXECUTING_TOOLS)
      } else {
        this.transitionTo(AgentState.COMPLETED)
      }
    } catch (error) {
      // A stream cut by the run signal is the user's Stop, not a failure: keep
      // the text that did arrive so the transcript shows what was said, then
      // end the run with the cancel event instead of the red RUN_ERROR banner.
      if (this.runSignal()?.aborted) {
        const partial = accu.buildMessage();
        // No tool_calls: whatever calls arrived were half-received, and an
        // assistant message with tool_calls but no tool results would make the
        // next request die on AI_MissingToolResultsError.
        if (typeof partial.content === 'string' && partial.content.length > 0) {
          this.context.frame.history.push({ role: 'assistant', content: partial.content, refusal: null });
        }
        this.cancelRun();
        return;
      }

      const errMsg = error instanceof Error ? error.message : String(error);
      this.context.error = errMsg;
      console.error('[chat-loop] callLLM failed:', error);
      this.emit({
        AgentId: this.agentDef.agentId,
        type: EventType.RUN_ERROR,
        message: `LLM call failed: ${errMsg}`
      });
      this.transitionTo(AgentState.FAILED);
      return;
    } finally {
      // No timer may outlive the call, on any path.
      if (timer !== null) clearTimeout(timer);
      endWaiting();
    }
  }
  private async executeTools(calls: ChatCompletionMessageToolCall[]) {
    const tool_promises: Promise<LiteLLMMessage>[] = [];

    // ask_parent is honoured only as the SOLE tool call of its assistant
    // message: a message that carries the question plus other calls would
    // suspend with those other calls unanswered, leaving an assistant
    // `tool_calls` entry half-answered that the provider refuses on resume.
    const lastAssistant = this.context.frame.history.findLast(m => m.role === 'assistant');
    const messageCallCount =
      lastAssistant && isAssistantWithToolCalls(lastAssistant)
        ? lastAssistant.tool_calls.length
        : calls.length;

    for (const call of calls) {
      if (call.type !== "function") continue;

      const emit = (event: CustomBaseEvent) => this.emit(event);

      emit({
        AgentId: this.agentDef.agentId,
        type: EventType.TOOL_CALL_START,
        toolCallId: call.id,
        toolCallName: call.function?.name,
      });

      await this.emitCli('tool_started', {
        toolCallId: call.id,
        toolName: call.function?.name,
        args: call.function?.arguments,
      });

      try {
        const args = JSON.parse(call.function.arguments);

        // Marker set at finalization (see callLLM): the raw arguments were
        // not valid JSON. Do not execute the tool with garbage args -- throw
        // so the existing catch below turns this into an explicit
        // "please retry" tool result for the model.
        if (
          args !== null &&
          typeof args === "object" &&
          !Array.isArray(args) &&
          "_malformed_json" in args
        ) {
          throw new Error(
            `Invalid JSON in arguments for tool '${call.function.name}' — please retry with valid JSON arguments`
          );
        }

        emit({
          AgentId: this.agentDef.agentId,
          type: EventType.TOOL_CALL_ARGS,
          toolCallId: call.id,
          delta: call.function.arguments,
        });

        emit({
          AgentId: this.agentDef.agentId,
          type: EventType.TOOL_CALL_END,
          toolCallId: call.id,
        });

        let toolPromise: Promise<LiteLLMMessage>;

        if (call.function.name === ASK_PARENT_TOOL_NAME) {
          // Checked before the core-tool branch: ask_parent IS a core tool, but
          // it is answered by suspending the loop, not by executing anything.
          toolPromise = this.askParent(call, args, messageCallCount);
        } else if (this.coreToolsManager?.isCoreTool(call.function.name)) {
          toolPromise = this.coreToolsManager.execute(call.function.name, call.id, args, this.runSignal());
        } else if (this.appContainer.agentToolsManager.isAgentTool(call.function.name)) {
          toolPromise = this.appContainer.agentToolsManager.execute(
            call.function.name,
            call.id,
            args,
            this.context.frame.frame_id,
            this.context.input.runId,
            this.context.input.threadId
          );
        } else if (this.appContainer.mcpManager.isRunning(call.function.name)) {
          toolPromise = this.appContainer.mcpManager.call(call.function.name, call.id, args, this.runSignal(), this.vfs.runRoot);
        } else {
          throw new Error(`Tool not found: ${call.function.name}`);
        }

        tool_promises.push(
          toolPromise.then(
            async (result) => {
              const content = typeof result.content === "string"
                ? result.content
                : JSON.stringify(result.content);

              emit({
                AgentId: this.agentDef.agentId,
                type: EventType.TOOL_CALL_RESULT,
                messageId: crypto.randomUUID(),
                toolCallId: call.id,
                role: "tool",
                content,
              });

              await this.emitCli('tool_finished', {
                toolCallId: call.id,
                toolName: call.function?.name,
                content,
                isError: false,
              });

              return result;
            },
            // A rejection of a normal tool must become a tool result exactly
            // like the synchronous catch above: the assistant message that
            // requested this call is already in history, so a missing
            // `role:'tool'` entry makes the next LLM call die with
            // AI_MissingToolResultsError. Only a suspension is rethrown -- the
            // `Promise.allSettled` below reads it to enter AWAITING_APPROVAL
            // (human approval) or AWAITING_PARENT (a child asked its parent).
            async (reason: unknown) => {
              // A suspension is rethrown for the allSettled pass below, which
              // reads it to enter AWAITING_APPROVAL / AWAITING_PARENT.
              if (reason instanceof AgentToolSuspended || reason instanceof ParentQuestionPending) throw reason;

              const error = reason instanceof Error ? reason : new Error(String(reason));
              const errorContent = JSON.stringify({ error: `Failed to execute: ${error.message}` });

              emit({
                AgentId: this.agentDef.agentId,
                type: EventType.TOOL_CALL_RESULT,
                messageId: crypto.randomUUID(),
                toolCallId: call.id,
                role: "tool",
                content: errorContent,
              });

              await this.emitCli('tool_finished', {
                toolCallId: call.id,
                toolName: call.function?.name,
                content: errorContent,
                isError: true,
              });

              return {
                role: "tool",
                tool_call_id: call.id,
                content: errorContent,
              };
            },
          )
        );
      } catch (e) {
        const error = e instanceof Error ? e : new Error(String(e));
        const errorContent = JSON.stringify({ error: `Failed to execute: ${error.message}` });

        emit({
          AgentId: this.agentDef.agentId,
          type: EventType.TOOL_CALL_RESULT,
          messageId: crypto.randomUUID(),
          toolCallId: call.id,
          role: "tool",
          content: errorContent,
        });

        await this.emitCli('tool_finished', {
          toolCallId: call.id,
          toolName: call.function?.name,
          content: errorContent,
          isError: true,
        });

        tool_promises.push(Promise.resolve({
          role: "tool",
          tool_call_id: call.id,
          content: errorContent,
        }));
      }
    }

    const tool_results = await Promise.allSettled(tool_promises);

    const suspendedChild = tool_results.find(
      (r) => r.status === "rejected" && r.reason instanceof AgentToolSuspended
    );
    const pendingQuestion = tool_results.find(
      (r): r is PromiseRejectedResult =>
        r.status === "rejected" && r.reason instanceof ParentQuestionPending
    );
    const otherErrors = tool_results.filter(
      (r): r is PromiseRejectedResult =>
        r.status === "rejected" &&
        !(r.reason instanceof AgentToolSuspended) &&
        !(r.reason instanceof ParentQuestionPending)
    );

    if (otherErrors.length > 0) {
      console.error("Tool execution errors:", otherErrors);
      for (const err of otherErrors) {
        console.error(err.reason);
      }
    }

    const completedTools = tool_results
      .filter((r): r is PromiseFulfilledResult<LiteLLMMessage> => r.status === "fulfilled")
      .map((r) => r.value);

    this.context.frame.history.push(...completedTools);

    if (pendingQuestion) {
      // A question is not a result: nothing is appended to history, so the
      // assistant message that asked stays unanswered until the delegation
      // manager appends the parent's reply as that call's tool result. The
      // conversation handle is assigned there too, never here.
      const reason = pendingQuestion.reason as ParentQuestionPending;
      this.context.frame.pending_question = { question: reason.question };
      this.transitionTo(AgentState.AWAITING_PARENT);
      return;
    }

    if (suspendedChild) {
      this.transitionTo(AgentState.AWAITING_APPROVAL);
      return;
    }
  }

  /**
   * The `ask_parent` branch. Two outcomes, and only these two:
   *
   *  - REFUSED as a plain tool error result, so the child can act on it: the
   *    frame is not a subagent (no parent to ask), the question is empty, or
   *    ask_parent was not the only call in its assistant message.
   *  - HONOURED: the returned promise rejects with `ParentQuestionPending`,
   *    which the allSettled pass in executeTools turns into AWAITING_PARENT
   *    with no tool result and no db write.
   */
  private askParent(
    call: ChatCompletionMessageToolCall,
    args: Record<string, unknown>,
    messageCallCount: number,
  ): Promise<LiteLLMMessage> {
    const refuse = (message: string): Promise<LiteLLMMessage> =>
      Promise.resolve({
        role: "tool",
        tool_call_id: call.id,
        content: JSON.stringify({ error: message }),
      });

    if (!this.context.frame.parent_frame_id) {
      return refuse(
        `${ASK_PARENT_TOOL_NAME} is only available to a delegated subagent — this agent has no parent agent to ask. Continue on your own, or finish your turn with the question in your final message.`,
      );
    }

    if (messageCallCount > 1) {
      return refuse(
        `${ASK_PARENT_TOOL_NAME} must be the only tool call in a message — call ${ASK_PARENT_TOOL_NAME} alone, then call your other tools once the answer arrives.`,
      );
    }

    const question = typeof args.question === "string" ? args.question.trim() : "";
    if (question.length === 0) {
      return refuse(`${ASK_PARENT_TOOL_NAME} requires a non-empty "question" argument.`);
    }

    return Promise.reject(new ParentQuestionPending(question));
  }

  private async ToolsNode() {
    const lastAssistantMessage: LiteLLMMessage | undefined = this.context.frame.history.findLast(
      m => m.role === 'assistant'
    )
    if (!lastAssistantMessage || !isAssistantWithToolCalls(lastAssistantMessage)) {
      throw new Error('No assistant message with tool calls found')
    }

    const lastAssistantIndex = this.context.frame.history.findLastIndex(m => m.role === 'assistant');
    const answeredIds = new Set(
      this.context.frame.history
        .slice(lastAssistantIndex + 1)
        .filter(m => m.role === 'tool')
        .map(m => m.tool_call_id)
    );

    const unanswered = lastAssistantMessage.tool_calls.filter(tc => !answeredIds.has(tc.id));

    const toExecute: ChatCompletionMessageToolCall[] = [];
    const toReject: ChatCompletionMessageToolCall[] = [];
    const needsHILCheck: ChatCompletionMessageToolCall[] = [];

    for (const call of unanswered) {
      const approval = this.context.frame.pending_approvals.find(ap => ap.tool_call.id === call.id);

      if (!approval) {
        needsHILCheck.push(call);
      } else if (approval.approval_status.approval === 'approved') {
        toExecute.push(call);
      } else if (approval.approval_status.approval === 'rejected') {
        toReject.push(call);
      }
    }

    for (const call of toReject) {
      const approval = this.context.frame.pending_approvals.find(ap => ap.tool_call.id === call.id);
      if (!approval) continue;
      this.context.frame.history.push({
        role: "tool",
        tool_call_id: call.id,
        content: JSON.stringify({
          error: "Rejected by user",
          feedback: approval.approval_status.feedback
        })
      });
    }
    const rejectedIds = new Set(toReject.map(t => t.id));
    this.context.frame.pending_approvals = this.context.frame.pending_approvals.filter(
      ap => !rejectedIds.has(ap.tool_call.id)
    );

    if (needsHILCheck.length > 0) {
      const newApprovals = this.appContainer.hillManager.hilCheck(needsHILCheck, {
        headless: this.context.input.headless === true,
        approvalMode: this.context.input.approvalMode,
        // Explicit flag wins over the legacy !headless default.
        canClientAnswer: this.context.input.canClientAnswer ?? (this.context.input.headless !== true),
      });

      // A headless policy decision arrives already approved/rejected. Rejections
      // become the same tool result a UI rejection produces, so the agent keeps
      // going; only pending cards wait for a human.
      const stillPending = newApprovals.filter(ap => ap.approval_status.approval === 'pending');
      const decidedRejected = newApprovals.filter(ap => ap.approval_status.approval === 'rejected');

      for (const approval of decidedRejected) {
        this.context.frame.history.push({
          role: "tool",
          tool_call_id: approval.tool_call.id,
          content: JSON.stringify({
            error: "Rejected by user",
            feedback: approval.approval_status.feedback,
          }),
        });
        await this.emitCli('approval_resolved', {
          toolCallId: approval.tool_call.id,
          decision: 'denied',
          source: 'policy',
        });
      }

      if (stillPending.length > 0) {
        this.context.frame.pending_approvals.push(...stillPending);
      }

      const deferredOrRejectedIds = new Set([
        ...stillPending.map(ap => ap.tool_call.id),
        ...decidedRejected.map(ap => ap.tool_call.id),
      ]);
      toExecute.push(...needsHILCheck.filter(call => !deferredOrRejectedIds.has(call.id)));
    }

    if (toExecute.length > 0) {

      await this.executeTools(toExecute);

      // A subagent asked its parent a question: the turn ends here, so the
      // CALLING_LLM transition at the end of ToolsNode must not overwrite
      // AWAITING_PARENT — that would resume the loop with the ask_parent call
      // still unanswered in history.
      if (this.context.currentState === AgentState.AWAITING_PARENT) return;

      const executedIds = new Set(toExecute.map(t => t.id));
      this.context.frame.pending_approvals = this.context.frame.pending_approvals.filter(
        ap => !executedIds.has(ap.tool_call.id)
      );
    }

    const pendingCount = this.context.frame.pending_approvals.filter(
      ap => ap.approval_status.approval === "pending"
    ).length;

    if (pendingCount > 0) {
      this.transitionTo(AgentState.AWAITING_APPROVAL);
      return;
    }

    this.transitionTo(AgentState.CALLING_LLM);
  }
}
