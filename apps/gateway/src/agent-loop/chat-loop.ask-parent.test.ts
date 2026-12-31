import { describe, test, expect, afterAll } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { AgentChatLoop } from './chat-loop';
import { AgentClient } from '../agent_client';
import { VirtualFileSystem } from '../system/sandbox';
import {
  createContext,
  type Agent,
  type AgentRequest,
  type AgentStackFrame,
  type LiteLLMMessage,
  type LiteLLMStreamedChunk,
  type RunAgentInput,
} from '../types';
import {
  ASK_PARENT_TOOL_NAME,
  CoreToolsManager,
  getAskParentToolDefinition,
  getCoreToolDefinitions,
} from '../tools/core/core_tools';
import type AppContainer from '../runtime';

const tmpRoot = await mkdtemp(join(import.meta.dir, '.ask-parent-test-'));

afterAll(async () => {
  await rm(tmpRoot, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Scripted model output
// ---------------------------------------------------------------------------

interface ScriptedCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

/** One assistant message that asks for tool calls. */
function toolCallsChunk(calls: ScriptedCall[]): LiteLLMStreamedChunk {
  return {
    id: 'chunk-1',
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
function textChunk(text: string): LiteLLMStreamedChunk {
  return {
    id: 'chunk-2',
    object: 'chat.completion.chunk',
    created: 0,
    model: 'test-model',
    choices: [{ index: 0, delta: { content: text }, finish_reason: 'stop' }],
  } as unknown as LiteLLMStreamedChunk;
}

function agentDef(agentId: string): Agent {
  return {
    agentId,
    agentDescription: 'a test agent',
    model: 'test-model',
    system_prompt: 'test-prompt.md',
    mcps: [],
    skills: [],
  };
}

// ---------------------------------------------------------------------------
// Loop harness: a container stub with a scripted agentClient
// ---------------------------------------------------------------------------

interface LoopHarness {
  loop: AgentChatLoop;
  frame: AgentStackFrame;
  /** Frame rows the loop tried to persist. Must stay empty for a question. */
  frameCreates: AgentStackFrame[];
  /** Every event the loop pushed on the run stream. */
  events: any[];
  /** The history of every request the loop sent to the model. */
  requests: LiteLLMMessage[][];
}

function makeLoop(options: {
  frame: AgentStackFrame;
  responses: LiteLLMStreamedChunk[][];
  runId?: string;
}): LoopHarness {
  const runId = options.runId ?? 'run-ask';
  const frame = options.frame;
  const agentId = frame.agent_id;
  const queue = [...options.responses];
  const frameCreates: AgentStackFrame[] = [];
  const events: any[] = [];
  const requests: LiteLLMMessage[][] = [];

  const container = {
    initConfig: { podletDir: tmpRoot },
    agentManager: { agents: { [agentId]: agentDef(agentId) } },
    // No generator kind: load() returns a chat model config or nothing at all.
    modelManager: { load: () => undefined, models: {} },
    skillManager: { availableSkills: {}, injectSkills: async (_names: string[], prompt: string) => prompt },
    mcpManager: {
      startserver: async () => {},
      isRunning: () => false,
      getTools: () => [],
      getInstructions: () => [],
    },
    agentToolsManager: {
      isAgentTool: () => false,
      getAgentAsToolDefinition: async () => [],
    },
    hillManager: { hilCheck: () => [] },
    frameCRUD: {
      create: async (f: AgentStackFrame) => {
        frameCreates.push(f);
      },
    },
    eventManager: { [runId]: { push: (event: any) => events.push(event), signal: undefined } },
    agentClient: {
      async *chatStream(_agentId: string, history: LiteLLMMessage[]) {
        requests.push([...history]);
        const next = queue.shift();
        if (!next) throw new Error('scripted agentClient: the loop asked for more responses than scripted');
        for (const chunk of next) yield chunk;
      },
    },
  } as unknown as AppContainer;

  const input: RunAgentInput = {
    message: { role: 'user', content: 'go' },
    runId,
    threadId: 'thread-1',
    agentId,
  };

  const loop = new AgentChatLoop(createContext(input, frame), container, agentId);
  return { loop, frame, frameCreates, events, requests };
}

function childFrame(overrides: Partial<AgentStackFrame> = {}): AgentStackFrame {
  return {
    frame_id: 'child-frame-1',
    parent_frame_id: 'parent-frame-1',
    answering_tool_call_id: 'tc-delegate',
    agent_id: 'agent_B',
    history: [{ role: 'user', content: 'do the thing' }],
    pending_approvals: [],
    status: 'running',
    ...overrides,
  };
}

function topLevelFrame(overrides: Partial<AgentStackFrame> = {}): AgentStackFrame {
  return childFrame({ frame_id: 'root-frame-1', parent_frame_id: undefined, agent_id: 'agent_A', ...overrides });
}

/** All role:'tool' results in a frame history, keyed by tool_call_id. */
function toolResults(frame: AgentStackFrame): Record<string, string> {
  const results: Record<string, string> = {};
  for (const message of frame.history) {
    if (message.role !== 'tool') continue;
    results[(message as { tool_call_id: string }).tool_call_id] = String(message.content);
  }
  return results;
}

// ---------------------------------------------------------------------------

describe('chat loop ask_parent branch', () => {
  test('a sole ask_parent call suspends the child with AWAITING_PARENT and writes no frame row', async () => {
    const { loop, frame, frameCreates, events, requests } = makeLoop({
      frame: childFrame(),
      responses: [[toolCallsChunk([{ id: 'tc-ask', name: 'ask_parent', args: { question: 'Which branch should I target?' } }])]],
    });

    const result = await loop.execute();

    expect(result.status).toBe('suspended');
    expect(result.pending_question).toEqual({ question: 'Which branch should I target?' });
    // The handle is the delegation manager's business, not the loop's.
    expect(Object.keys(result.pending_question!)).toEqual(['question']);

    // No db write: the only frameCRUD.create left in the codebase is the
    // human-approval suspension, which this path never reaches.
    expect(frameCreates).toEqual([]);

    // The loop moved to AWAITING_PARENT and stopped there.
    expect(events.some(e => e.type === 'STEP_STARTED' && e.stepName === 'AWAITING_PARENT')).toBe(true);

    // Nothing was appended after the assistant message that asked: the
    // question has no tool result yet.
    expect(result.history).toHaveLength(2);
    expect(result.history[1].role).toBe('assistant');
    expect(toolResults(result)).toEqual({});

    // It stopped after the first LLM call; it did not ask the model again.
    expect(requests).toHaveLength(1);
  });

  test('ask_parent accompanied by another call returns a tool error and does not suspend', async () => {
    const { loop, frameCreates, events, requests } = makeLoop({
      frame: childFrame(),
      responses: [
        [
          toolCallsChunk([
            { id: 'tc-ask', name: 'ask_parent', args: { question: 'Which branch should I target?' } },
            { id: 'tc-read', name: 'read_file', args: { paths: ['workspace/missing.txt'] } },
          ]),
        ],
        [textChunk('I will carry on without asking.')],
      ],
    });

    const result = await loop.execute();

    expect(result.status).toBe('completed');
    expect(result.pending_question).toBeUndefined();
    expect(frameCreates).toEqual([]);
    expect(events.some(e => e.type === 'STEP_STARTED' && e.stepName === 'AWAITING_PARENT')).toBe(false);

    // Both calls got a result — no half-answered tool_calls array.
    const results = toolResults(result);
    expect(Object.keys(results).sort()).toEqual(['tc-ask', 'tc-read']);
    expect(results['tc-ask']).toContain('alone');

    // The loop went back to the model with the refusal, as a normal tool error.
    expect(requests).toHaveLength(2);
    expect(result.history.at(-1)).toMatchObject({ role: 'assistant', content: 'I will carry on without asking.' });
  });

  test('a top-level frame never gets the tool honoured, it is refused as a plain tool error', async () => {
    const { loop, events } = makeLoop({
      frame: topLevelFrame(),
      responses: [
        [toolCallsChunk([{ id: 'tc-ask', name: 'ask_parent', args: { question: 'Who are you?' } }])],
        [textChunk('Nobody to ask, then.')],
      ],
    });

    const result = await loop.execute();

    expect(result.status).toBe('completed');
    expect(result.pending_question).toBeUndefined();
    expect(events.some(e => e.type === 'STEP_STARTED' && e.stepName === 'AWAITING_PARENT')).toBe(false);

    const results = toolResults(result);
    expect(results['tc-ask']).toContain('subagent');
  });

  test('an empty question is refused as a tool error, not honoured', async () => {
    const { loop } = makeLoop({
      frame: childFrame(),
      responses: [
        [toolCallsChunk([{ id: 'tc-ask', name: 'ask_parent', args: { question: '   ' } }])],
        [textChunk('fine')],
      ],
    });

    const result = await loop.execute();

    expect(result.status).toBe('completed');
    expect(result.pending_question).toBeUndefined();
    expect(toolResults(result)['tc-ask']).toContain('non-empty');
  });
});

// ---------------------------------------------------------------------------
// The tool set the client sends: ask_parent for subagents only
// ---------------------------------------------------------------------------

describe('ask_parent tool advertising', () => {
  const CORE_WITHOUT_VISION = ['read_file', 'execute_shell', 'write_file', 'apply_diff', 'stage_files'];

  function makeClient(): AgentClient {
    const container = {
      initConfig: { podletDir: tmpRoot, llmApiUrl: 'http://127.0.0.1:9' },
      agentManager: {
        agents: { agent_A: agentDef('agent_A') },
        getAgentprompt: async () => 'you are a test agent',
      },
      // Chat model with no declared capabilities: see_image is gated away.
      modelManager: { load: () => undefined, models: { 'test-model': { provider: 'test', model: 'test-model' } } },
      skillManager: { availableSkills: {}, injectSkills: async (_n: string[], prompt: string) => prompt },
      mcpManager: { getTools: () => [], getInstructions: () => [] },
      agentToolsManager: { getAgentAsToolDefinition: async () => [] },
    } as unknown as AppContainer;
    return new AgentClient(container);
  }

  /** Run one chatStream against a stubbed fetch and return the request body. */
  async function captureRequest(options?: { isSubagent: boolean }): Promise<AgentRequest> {
    const originalFetch = globalThis.fetch;
    let captured: AgentRequest | undefined;
    globalThis.fetch = (async (_url: unknown, init: any) => {
      captured = JSON.parse(init.body) as AgentRequest;
      return new Response('data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }) as unknown as typeof fetch;

    try {
      const vfs = new VirtualFileSystem(tmpRoot, 'run-advertise');
      await vfs.ensureRunRoot();
      const client = makeClient();
      for await (const _chunk of client.chatStream(
        'agent_A',
        [{ role: 'user', content: 'hi' }],
        vfs,
        undefined,
        options,
      )) {
        // no chunks in the stub response
      }
    } finally {
      globalThis.fetch = originalFetch;
    }

    if (!captured) throw new Error('the stubbed fetch was never called');
    return captured;
  }

  const toolNames = (request: AgentRequest): string[] =>
    (request.tools ?? []).map((tool: any) => tool.function.name);

  test('a top-level agent is not offered ask_parent, and its tool list is unchanged', async () => {
    const withDefaultOptions = await captureRequest();
    const explicitTopLevel = await captureRequest({ isSubagent: false });

    expect(toolNames(withDefaultOptions)).toEqual(CORE_WITHOUT_VISION);
    expect(toolNames(withDefaultOptions)).not.toContain(ASK_PARENT_TOOL_NAME);
    // Byte-identical whether the flag is absent or explicitly false.
    expect(JSON.stringify(withDefaultOptions)).toBe(JSON.stringify(explicitTopLevel));
  });

  test('a subagent is offered ask_parent, with a single required question parameter', async () => {
    const subagent = await captureRequest({ isSubagent: true });
    const topLevel = await captureRequest({ isSubagent: false });

    expect(toolNames(subagent)).toEqual([...CORE_WITHOUT_VISION, ASK_PARENT_TOOL_NAME]);

    const definition = (subagent.tools ?? []).find(
      (tool: any) => tool.function.name === ASK_PARENT_TOOL_NAME,
    ) as any;
    expect(definition.function.parameters.required).toEqual(['question']);
    expect(Object.keys(definition.function.parameters.properties)).toEqual(['question']);

    // The only difference from the top-level request is the extra tool.
    expect(subagent.tools!.length).toBe(topLevel.tools!.length + 1);
  });

  test('ask_parent is a registered core tool but not an always-advertised one', () => {
    const manager = new CoreToolsManager();

    expect(manager.isCoreTool(ASK_PARENT_TOOL_NAME)).toBe(true);
    const alwaysAdvertised = getCoreToolDefinitions().map((tool: any) => tool.function.name);
    expect(alwaysAdvertised).not.toContain(ASK_PARENT_TOOL_NAME);
    expect(alwaysAdvertised).toEqual([
      'read_file', 'execute_shell', 'write_file', 'apply_diff', 'stage_files', 'see_image',
    ]);

    // ChatCompletionTool is a union; assert on the function-tool shape.
    const standalone = getAskParentToolDefinition() as any;
    expect(standalone.function.name).toBe(ASK_PARENT_TOOL_NAME);
    expect(standalone.function.parameters).toMatchObject({
      type: 'object',
      required: ['question'],
      properties: { question: { type: 'string' } },
    });
  });
});
