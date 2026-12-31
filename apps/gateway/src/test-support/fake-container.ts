import { DelegationMemory } from '../agent-loop/delegation-memory';
import { AgentToolManager } from '../tools/agents-as-tools';
import type AppContainer from '../runtime';
import type {
  Agent,
  AgentStackFrame,
  LiteLLMMessage,
  LiteLLMStreamedChunk,
} from '../types';

/**
 * A minimal, scripted stand-in for `AppContainer`, for tests that need a real
 * `AgentToolManager` / `AgentChatLoop` without a model, a db or a podlet dir
 * full of files.
 *
 * The ONLY thing that is faked at the "AI" boundary is `agentClient.chatStream`:
 * a test hands in a `respond` callback and gets back the chunks it returns. The
 * delegation manager, the chat loop, the delegation registry and the HIL check
 * are the real implementations.
 */

/** What the scripted model is told about the request it has to answer. */
export interface ScriptedRequest {
  agentId: string;
  /** Deep copy of the history the loop sent. */
  history: LiteLLMMessage[];
  /** Index of this request among every request the stub has served. */
  index: number;
}

export interface FakeContainerOptions {
  podletDir: string;
  /** The agents that exist. `agent_<id>` tools are only built for those. */
  agents: Agent[];
  /** Chunks the scripted model answers ONE request with. */
  respond: (request: ScriptedRequest) => LiteLLMStreamedChunk[];
  /** Run id the event stream is registered under. Defaults to `run-fake`. */
  runId?: string;
}

export interface FakeContainerHarness {
  container: AppContainer;
  /** Every LLM request the loop sent, in order. */
  requests: ScriptedRequest[];
  /** Every AG-UI event pushed on the run's stream. */
  events: any[];
  /** Frame rows the loop tried to write. Only a human approval may add one. */
  frameCreates: AgentStackFrame[];
  /** The one registry the manager (and, in a test, the orchestrator) shares. */
  delegationMemory: DelegationMemory;
  /** The real delegation manager, wired to this container. */
  agentToolsManager: AgentToolManager;
}

export function agentDef(agentId: string, overrides: Partial<Agent> = {}): Agent {
  return {
    agentId,
    agentDescription: 'a test agent',
    model: 'test-model',
    system_prompt: 'test-prompt.md',
    mcps: [],
    skills: [],
    ...overrides,
  };
}

/** One assistant message that asks for tool calls. */
export function toolCallsChunk(calls: Array<{ id: string; name: string; args: Record<string, unknown> }>): LiteLLMStreamedChunk {
  return {
    id: 'chunk-calls',
    object: 'chat.completion.chunk',
    created: 0,
    model: 'test-model',
    choices: [
      {
        index: 0,
        delta: {
          tool_calls: calls.map((call, index) => ({
            index,
            id: call.id,
            type: 'function',
            function: { name: call.name, arguments: JSON.stringify(call.args) },
          })),
        },
        finish_reason: 'tool_calls',
      },
    ],
  } as unknown as LiteLLMStreamedChunk;
}

/** One assistant message that just answers. */
export function textChunk(text: string): LiteLLMStreamedChunk {
  return {
    id: 'chunk-text',
    object: 'chat.completion.chunk',
    created: 0,
    model: 'test-model',
    choices: [{ index: 0, delta: { content: text }, finish_reason: 'stop' }],
  } as unknown as LiteLLMStreamedChunk;
}

export function makeFakeContainer(options: FakeContainerOptions): FakeContainerHarness {
  const runId = options.runId ?? 'run-fake';
  const requests: ScriptedRequest[] = [];
  const events: any[] = [];
  const frameCreates: AgentStackFrame[] = [];
  const delegationMemory = new DelegationMemory();

  const agents: Record<string, Agent> = {};
  for (const agent of options.agents) agents[agent.agentId] = agent;

  const container: any = {
    initConfig: { podletDir: options.podletDir },
    agentManager: {
      agents,
      getAgentprompt: async () => 'you are a test agent',
    },
    // No generator kind: load() returns nothing, so every agent is a chat agent.
    modelManager: { load: () => undefined, models: { 'test-model': { provider: 'test', model: 'test-model' } } },
    skillManager: {
      availableSkills: {},
      injectSkills: async (_names: string[], prompt: string) => prompt,
    },
    mcpManager: {
      startserver: async () => {},
      isRunning: () => false,
      getTools: () => [],
      getInstructions: () => [],
    },
    hillManager: { hilCheck: () => [] },
    frameCRUD: {
      create: async (frame: AgentStackFrame) => {
        frameCreates.push(frame);
      },
    },
    historyManager: {
      update: async () => {},
    },
    eventManager: {
      [runId]: {
        push: (event: any) => events.push(event),
        // A real (never-aborted) signal: the loop and the orchestrator both
        // read `eventManager[runId].signal.aborted`.
        signal: new AbortController().signal,
      },
    },
    delegationMemory,
    agentClient: {
      async *chatStream(agentId: string, history: LiteLLMMessage[]) {
        const request: ScriptedRequest = {
          agentId,
          // Deep copy: a later push into the frame's history must not change
          // what this request looked like.
          history: structuredClone(history),
          index: requests.length,
        };
        requests.push(request);
        for (const chunk of options.respond(request)) yield chunk;
      },
    },
  };

  container.agentToolsManager = new AgentToolManager(container);

  return {
    container: container as AppContainer,
    requests,
    events,
    frameCreates,
    delegationMemory,
    agentToolsManager: container.agentToolsManager,
  };
}

/** The role:'tool' results of a history, keyed by tool_call_id. */
export function toolResultsOf(history: LiteLLMMessage[]): Record<string, string> {
  const results: Record<string, string> = {};
  for (const message of history) {
    if (message.role !== 'tool') continue;
    results[(message as { tool_call_id: string }).tool_call_id] = String(message.content);
  }
  return results;
}
