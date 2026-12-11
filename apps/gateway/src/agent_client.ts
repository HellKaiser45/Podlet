import type { ChatCompletionChunk, ChatCompletionMessage, ChatCompletionMessageToolCall } from 'openai/resources/chat/completions';
import type { AgentRequest, AgentStreamEvent, LiteLLMStreamedChunk, ThinkingAnthropic, LiteLLMDelta, LiteLLMMessage, ProviderToolEvent } from './types';
import AppContainer from './runtime';
import { getCoreToolDefinitions } from './tools/core/core_tools';
import { VirtualFileSystem } from './system/sandbox';
import { hydrateVisionHistory } from './system/vision-hydrate';
import { generationModels, getCapabilities } from './system/capabilities';

export class AgentClient {
  private readonly streamEndpoint = '/chat/stream'
  private readonly appContainer: AppContainer

  constructor(appcontainer: AppContainer) {
    this.appContainer = appcontainer;
  }

  private async buildRequest(agentId: string, history: LiteLLMMessage[], vfileSystem: VirtualFileSystem): Promise<AgentRequest> {
    const agent = this.appContainer.agentManager.agents[agentId];
    const model = this.appContainer.modelManager.models[agent.model];
    // Which generation tools to advertise depends on whether a configured model
    // can actually serve that kind, so it is resolved before building the list.
    const [imageGeneration, speechGeneration, videoGeneration, caps] = await Promise.all([
      generationModels(this.appContainer, 'image').then(l => l.length > 0),
      generationModels(this.appContainer, 'speech').then(l => l.length > 0),
      generationModels(this.appContainer, 'video').then(l => l.length > 0),
      getCapabilities(this.appContainer, agent.model),
    ]);

    const tools = [
      ...this.appContainer.mcpManager.getTools(agent.mcps || []),
      ...getCoreToolDefinitions({
        generation: { image: imageGeneration, speech: speechGeneration, video: videoGeneration },
      }),
      ...await this.appContainer.agentToolsManager.getAgentAsToolDefinition(agent.subAgents || []),
    ];

    const visionEnabled = this.appContainer.initConfig.vision?.enabled !== false;
    // A model that positively reports no vision must not be offered see_image,
    // because the tool would only inject images it cannot read. Unknown
    // capabilities (null) keep the tool: hiding what the model may well support
    // is the worse failure.
    const capabilitiesAllowVision = caps === null || caps.supports_vision !== false;
    const gatedTools = visionEnabled && capabilitiesAllowVision
      ? tools
      : tools.filter((tool: any) => tool?.function?.name !== 'see_image');

    const cleanedTools = gatedTools.map((tool: any) => {
      if (tool?.type === "function" && tool.function) {
        return { ...tool, function: { ...tool.function, strict: false } };
      }
      return tool;
    });

    const systemPrompt = await this.appContainer.skillManager.injectSkills(agent.skills || [], await this.appContainer.agentManager.getAgentprompt(agentId), vfileSystem);
    const updatedSystemPrompt = await vfileSystem.getContextTree()

    const hydrated = await hydrateVisionHistory(history, vfileSystem);

    return {
      provider: model.provider,
      model: model.model,
      configpath: this.appContainer.initConfig.podletDir,
      api_key_name: model.api_key_name,
      temperature: model.temperature ?? undefined,
      reasoning_effort: agent.thinking && agent.thinking !== 'default'
        ? agent.thinking
        : undefined,
      base_url: model.base_url ?? undefined,
      system_prompt: systemPrompt + `\n\n` + updatedSystemPrompt,
      history: hydrated as AgentRequest['history'],
      tools: cleanedTools.length > 0 ? cleanedTools : undefined,
      response_format: agent.response_format,
      builtin_tools: agent.builtin_tools,
    }
  }

  async *chatStream(agentId: string, history: LiteLLMMessage[], vfileSystem: VirtualFileSystem): AsyncGenerator<LiteLLMStreamedChunk | ProviderToolEvent, void, unknown> {
    const request = await this.buildRequest(agentId, history, vfileSystem)
    const baseUrl = this.appContainer.initConfig.llmApiUrl.replace(/\/$/, '');
    const url = baseUrl + this.streamEndpoint;

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        "Content-Type": "application/json",
        "Accept": "text/event-stream",
      },
      body: JSON.stringify(request),
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Agent Server Error ${response.status}: ${errorText}`);
    }

    if (!response.body) {
      throw new Error(`Agent Server Error ${response.status}: No body`);
    }

    const decoder = new TextDecoder();
    let buffer = "";
    let doneReceived = false;

    stream: for await (const chunk of response.body) {
      buffer += decoder.decode(chunk);
      const parts = buffer.split('\n\n');
      buffer = parts.pop() ?? "";

      for (const part of parts) {
        const trimmed = part.trim();
        if (!trimmed.startsWith('data: ')) continue;

        const data = trimmed.slice(6);
        if (data === '[DONE]') {
          doneReceived = true;
          break stream;
        }

        let event: unknown;
        try {
          event = JSON.parse(data);
        } catch (error) {
          throw new Error(
            `Agent Server Error: invalid SSE JSON: ${error instanceof Error ? error.message : String(error)}`
          );
        }

        if (!event || typeof event !== "object") {
          throw new Error("Agent Server Error: invalid SSE event");
        }

        const typedEvent = event as Partial<AgentStreamEvent>;
        if (typedEvent.type === "error") {
          const errorMessage = "error" in event && typeof event.error === "string"
            ? event.error
            : "Unknown LLM service error";
          const errorType = "error_type" in event && typeof event.error_type === "string"
            ? ` [${event.error_type}]`
            : "";
          throw new Error(errorMessage + errorType);
        }

        // A provider-executed tool (e.g. web_search) reports its citations in a
        // dedicated event; it carries no choices, so it is yielded as-is.
        if (typedEvent.type === "provider_tool") {
          const providerEvent = event as ProviderToolEvent;
          if (typeof providerEvent.name !== "string" || !Array.isArray(providerEvent.citations)) {
            throw new Error("Agent Server Error: invalid provider_tool SSE event");
          }
          yield providerEvent;
          continue;
        }

        if (typedEvent.type !== "chunk" || !("chunk" in event) || !event.chunk) {
          throw new Error("Agent Server Error: invalid SSE event type");
        }

        const chunkEvent = event.chunk as LiteLLMStreamedChunk;
        if (!Array.isArray(chunkEvent.choices)) {
          throw new Error("Agent Server Error: invalid LLM chunk");
        }

        yield chunkEvent;
      }
    }

    if (!doneReceived) {
      throw new Error("Agent Server Error: stream ended before [DONE]");
    }
  }
}

export class MessageAccumulator {
  private content: string = "";
  private reasoningContent: string = "";
  private thinkingBlocks: ThinkingAnthropic[] = [];
  private toolCalls: Record<number, Partial<ChatCompletionChunk.Choice.Delta.ToolCall>> = {};

  constructMessage(delta: LiteLLMDelta) {
    if (delta.reasoning_content) this.reasoningContent += delta.reasoning_content;
    if (delta.content) this.content += delta.content;
    if (delta.thinking_blocks) this.thinkingBlocks.push(...delta.thinking_blocks);

    if (delta.tool_calls) {
      for (const tc of delta.tool_calls) {
        const existing = this.toolCalls[tc.index];
        if (existing) {
          if (tc.id) this.toolCalls[tc.index].id = tc.id;
          if (tc.function?.name) existing.function!.name = tc.function.name;
          if (tc.function?.arguments) existing.function!.arguments += tc.function.arguments;
        } else {
          this.toolCalls[tc.index] = {
            id: tc.id,
            type: 'function',
            function: {
              name: tc.function?.name || "",
              arguments: tc.function?.arguments || "",
            }
          }
        }
      }
    }
  }

  buildMessage(): ChatCompletionMessage & { reasoning_content?: string; thinking_blocks?: ThinkingAnthropic[]; } {
    const toolCallsArray: ChatCompletionMessageToolCall[] = Object.entries(this.toolCalls)
      .sort(([a], [b]) => parseInt(a) - parseInt(b))
      .map(([, tc]) => tc)
      .filter((tc): tc is Partial<ChatCompletionChunk.Choice.Delta.ToolCall> & { id: string; type: 'function'; function: { name: string; arguments: string } } =>
        tc.id !== undefined &&
        tc.type === 'function' &&
        tc.function !== undefined
      )
      .map(tc => ({
        id: tc.id!,
        type: 'function' as const,
        function: {
          name: tc.function!.name || "",
          arguments: tc.function!.arguments || "",
        }
      }));

    const baseMessage: ChatCompletionMessage = {
      role: "assistant",
      content: this.content || null,
      tool_calls: toolCallsArray.length > 0 ? toolCallsArray : undefined,
      refusal: null,
    };

    return {
      ...baseMessage,
      reasoning_content: this.reasoningContent || undefined,
      thinking_blocks: this.thinkingBlocks.length > 0 ? this.thinkingBlocks : undefined,
    };
  }
}
