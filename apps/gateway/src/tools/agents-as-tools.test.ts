import { describe, test, expect, afterAll } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  agentDef,
  makeFakeContainer,
  textChunk,
  toolCallsChunk,
  toolResultsOf,
  type FakeContainerHarness,
  type ScriptedRequest,
} from '../test-support/fake-container';
import { AgentChatLoop } from '../agent-loop/chat-loop';
import { DELEGATION_TTL_MS } from '../agent-loop/delegation-memory';
import { createContext, type AgentStackFrame, type LiteLLMMessage, type LiteLLMStreamedChunk, type RunAgentInput } from '../types';

const tmpRoot = await mkdtemp(join(import.meta.dir, '.agents-as-tools-test-'));

afterAll(async () => {
  await rm(tmpRoot, { recursive: true, force: true });
});

const RUN = 'run-fake';
const PARENT = 'parent-frame-1';
/** The child agent's id... */
const CHILD_AGENT = 'agent_B';
/** ... and the tool the parent calls to reach it (`agent_<id>`). */
const CHILD = `agent_${CHILD_AGENT}`;

/** The task text. It must appear in the child's SECOND request exactly once. */
const TASK = 'MIGRATE-THE-DATABASE please';
const QUESTION = 'Which branch should I target?';

function harness(respond: (request: ScriptedRequest) => LiteLLMStreamedChunk[]): FakeContainerHarness {
  return makeFakeContainer({
    podletDir: tmpRoot,
    agents: [agentDef('agent_A'), agentDef(CHILD_AGENT)],
    respond,
  });
}

const lastToolContent = (history: LiteLLMMessage[]): string => {
  const last = history.at(-1);
  if (!last || last.role !== 'tool') return '';
  return String((last as { content: unknown }).content);
};

/** The child asks once, then finishes with whatever the parent replied. */
function askThenFinish(options: { question?: string } = {}) {
  return (request: ScriptedRequest): LiteLLMStreamedChunk[] => {
    const asked = request.history.some(m => m.role === 'assistant');
    if (!asked) {
      return [toolCallsChunk([{ id: 'ask-1', name: 'ask_parent', args: { question: options.question ?? QUESTION } }])];
    }
    return [textChunk(`done with ${lastToolContent(request.history)}`)];
  };
}

/** Delegate the task once and return the parsed `needs_input` payload. */
async function delegate(fake: FakeContainerHarness, task: string = TASK, toolCallId = 'tc-delegate-1') {
  const result = await fake.agentToolsManager.execute(
    CHILD,
    toolCallId,
    { task },
    PARENT,
    RUN,
    'thread-1',
  );
  return { result, payload: JSON.parse(String(result.content)) };
}

// ---------------------------------------------------------------------------

describe('agent tool: a child asks its parent', () => {
  test('the question comes back as a NORMAL tool result carrying a handle — no frame row, no throw', async () => {
    const fake = harness(askThenFinish());

    const { result, payload } = await delegate(fake);

    expect(result.role).toBe('tool');
    expect(result.tool_call_id).toBe('tc-delegate-1');
    expect(payload).toEqual({
      status: 'needs_input',
      conversation: 'd1',
      question: QUESTION,
      how_to_reply: 'call this tool again with answer=<your reply> and conversation=d1 — do not repeat the task',
    });

    // A question is parked in memory only: the loop never persisted a frame.
    expect(fake.frameCreates).toEqual([]);
    expect(fake.delegationMemory.size(RUN)).toBe(1);
    const open = fake.delegationMemory.openUnder(PARENT);
    expect(open).toHaveLength(1);
    expect(open[0].handle).toBe('d1');
    expect(open[0].question).toBe(QUESTION);
    expect(open[0].completed).toBe(false);
  });

  test('answering with `answer` ALONE resumes the child with its history intact — the task is never re-sent', async () => {
    const fake = harness(askThenFinish());
    await delegate(fake);

    const answered = await fake.agentToolsManager.execute(
      CHILD,
      'tc-answer-1',
      { answer: 'main' }, // no conversation: exactly one is open under this parent
      PARENT,
      RUN,
      'thread-1',
    );

    expect(answered.role).toBe('tool');
    expect(answered.tool_call_id).toBe('tc-answer-1');
    expect(String(answered.content)).toBe('done with main');

    // Two child requests: the one that asked, and the resumed one.
    const childRequests = fake.requests.filter(r => r.agentId === CHILD_AGENT);
    expect(childRequests).toHaveLength(2);

    const second = childRequests[1].history;
    // The whole conversation came along: task, the question, the answer.
    expect(second).toHaveLength(3);
    expect(second[0]).toEqual({ role: 'user', content: TASK });
    expect(second[1].role).toBe('assistant');
    expect((second[1] as any).tool_calls[0].id).toBe('ask-1');
    // The answer is the tool RESULT of the call that asked: no tool_call is left dangling.
    expect(second[2]).toEqual({ role: 'tool', tool_call_id: 'ask-1', content: 'main' });

    // The task text was NOT sent again: it appears exactly once in the request.
    const sent = JSON.stringify(second);
    expect(sent.split(TASK).length - 1).toBe(1);
    // ... and no fresh 0-shot prompt was prepended.
    expect(second.filter(m => m.role === 'user')).toHaveLength(1);

    // The finished child keeps its conversation open for the rest of the turn.
    const slot = fake.delegationMemory.openUnder(PARENT)[0];
    expect(slot.completed).toBe(true);
    expect(fake.delegationMemory.isCompletedOpen(slot.childFrameId)).toBe(true);
  });

  test('the answer is visible in the streamed transcript as the ask_parent tool result', async () => {
    const fake = harness(askThenFinish());
    await delegate(fake);

    await fake.agentToolsManager.execute(CHILD, 'tc-answer-1', { answer: 'main' }, PARENT, RUN, 'thread-1');

    const results = fake.events.filter(
      e => e.type === 'TOOL_CALL_RESULT' && e.toolCallId === 'ask-1',
    );
    expect(results).toHaveLength(1);
    expect(results[0].AgentId).toBe(CHILD_AGENT);
    expect(results[0].content).toBe('main');
    expect(results[0].role).toBe('tool');
  });

  test('a child that asks again keeps the same handle and is answered again on it', async () => {
    const questions = [QUESTION, 'And which remote?'];
    const fake = harness(request => {
      const asked = request.history.filter(m => m.role === 'assistant' && (m as any).tool_calls?.length).length;
      if (asked < 2) {
        return [toolCallsChunk([{ id: `ask-${asked + 1}`, name: 'ask_parent', args: { question: questions[asked] } }])];
      }
      return [textChunk(`done with ${lastToolContent(request.history)}`)];
    });

    const first = await delegate(fake);
    expect(first.payload.conversation).toBe('d1');

    const second = await fake.agentToolsManager.execute(
      CHILD,
      'tc-answer-1',
      { answer: 'main', conversation: 'd1' },
      PARENT,
      RUN,
      'thread-1',
    );
    const secondPayload = JSON.parse(String(second.content));
    expect(secondPayload.status).toBe('needs_input');
    expect(secondPayload.conversation).toBe('d1');
    expect(secondPayload.question).toBe('And which remote?');

    const slot = fake.delegationMemory.openUnder(PARENT);
    expect(slot).toHaveLength(1);
    expect(slot[0].questions).toBe(2);

    const third = await fake.agentToolsManager.execute(
      CHILD,
      'tc-answer-2',
      { answer: 'origin' },
      PARENT,
      RUN,
      'thread-1',
    );
    expect(String(third.content)).toBe('done with origin');

    // The three requests grow one exchange at a time, never restarting.
    const childRequests = fake.requests.filter(r => r.agentId === CHILD_AGENT);
    expect(childRequests.map(r => r.history.length)).toEqual([1, 3, 5]);
    expect(toolResultsOf(childRequests[2].history)).toEqual({ 'ask-1': 'main', 'ask-2': 'origin' });
  });
});

// ---------------------------------------------------------------------------

describe('agent tool: regression for a child that never asks', () => {
  test('no slot is created, the result is the child text verbatim, the events are unchanged', async () => {
    const fake = harness(() => [textChunk('All done.')]);

    const result = await fake.agentToolsManager.execute(CHILD, 'tc-delegate-1', { task: TASK }, PARENT, RUN, 'thread-1');

    // Same passthrough as before: the child's final text, unquoted.
    expect(String(result.content)).toBe('All done.');
    expect(result.role).toBe('tool');
    expect(result.tool_call_id).toBe('tc-delegate-1');

    // Nothing was parked, nothing was persisted, and the child was called once.
    expect(fake.delegationMemory.size()).toBe(0);
    expect(fake.frameCreates).toEqual([]);
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0].history).toEqual([{ role: 'user', content: TASK }]);

    // The event sequence is the one a plain 0-shot child has always produced.
    expect(fake.events.map(e => (e.type === 'STEP_FINISHED' || e.type === 'STEP_STARTED' ? `${e.type}:${e.stepName}` : e.type))).toEqual([
      'STEP_FINISHED:INITIALIZING',
      'STEP_STARTED:CALLING_LLM',
      'TEXT_MESSAGE_CHUNK',
      'STEP_FINISHED:CALLING_LLM',
      'STEP_STARTED:COMPLETED',
    ]);
  });
});

// ---------------------------------------------------------------------------

describe('agent tool: 12 parallel delegations that each ask', () => {
  test('every answer lands in its own child — 12 handles, 12 distinct histories, no cross-talk', async () => {
    const fake = harness(request => {
      const task = String(request.history[0].content);
      const index = /task-(\d+)/.exec(task)?.[1];
      if (index === undefined) throw new Error(`unexpected task text: ${task}`);
      const asked = request.history.some(m => m.role === 'assistant');
      if (!asked) {
        return [toolCallsChunk([{ id: `ask-${index}`, name: 'ask_parent', args: { question: `question-${index}` } }])];
      }
      return [textChunk(`done-${index}: ${lastToolContent(request.history)}`)];
    });

    const delegations = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        fake.agentToolsManager.execute(CHILD, `tc-delegate-${i}`, { task: `task-${i}` }, PARENT, RUN, 'thread-1'),
      ),
    );

    const payloads = delegations.map(d => JSON.parse(String(d.content)));
    const handles = payloads.map(p => p.conversation);
    expect(new Set(handles).size).toBe(12);
    expect(fake.delegationMemory.size(RUN)).toBe(12);
    expect(fake.delegationMemory.openUnder(PARENT)).toHaveLength(12);

    // Each parent-facing handle names the question of ITS own child.
    for (const payload of payloads) {
      expect(payload.status).toBe('needs_input');
      expect(payload.question).toMatch(/^question-\d+$/);
      const index = /question-(\d+)/.exec(payload.question)![1];
      expect(payload.how_to_reply).toContain(`conversation=${payload.conversation}`);
      // Answer that one child with an answer that only it should receive.
      const answered = await fake.agentToolsManager.execute(
        CHILD,
        `tc-answer-${index}`,
        { answer: `answer-${index}`, conversation: payload.conversation },
        PARENT,
        RUN,
        'thread-1',
      );
      expect(String(answered.content)).toBe(`done-${index}: answer-${index}`);
    }

    // No cross-talk: every child's own history is the one that was resumed.
    const childRequests = fake.requests.filter(r => r.agentId === CHILD_AGENT);
    expect(childRequests).toHaveLength(24);
    for (let i = 0; i < 12; i++) {
      const resumed = childRequests.filter(r =>
        String(r.history[0].content) === `task-${i}` && r.history.length > 1,
      );
      expect(resumed).toHaveLength(1);
      expect(resumed[0].history).toHaveLength(3);
      expect(toolResultsOf(resumed[0].history)).toEqual({ [`ask-${i}`]: `answer-${i}` });
    }

    // All 12 finished conversations stay open on their own handles.
    const open = fake.delegationMemory.openUnder(PARENT);
    expect(open).toHaveLength(12);
    expect(open.every(slot => slot.completed)).toBe(true);
  });
});

// ---------------------------------------------------------------------------

describe('agent tool: answering a finished-but-open conversation', () => {
  test('a follow-up on a completed conversation resumes the same child', async () => {
    const fake = harness(request => {
      const asked = request.history.some(m => m.role === 'assistant');
      if (!asked) return [toolCallsChunk([{ id: 'ask-1', name: 'ask_parent', args: { question: QUESTION } }])];
      const last = request.history.at(-1);
      if (last?.role === 'tool') return [textChunk(`done with ${lastToolContent(request.history)}`)];
      // A follow-up message on an idle child.
      return [textChunk(`second pass: ${String((last as { content: unknown }).content)}`)];
    });

    // First exchange: the child asks, the parent answers, the child finishes.
    await delegate(fake);
    const first = await fake.agentToolsManager.execute(
      CHILD,
      'tc-answer-1',
      { answer: 'main' },
      PARENT,
      RUN,
      'thread-1',
    );
    expect(String(first.content)).toBe('done with main');
    const slot = fake.delegationMemory.openUnder(PARENT)[0];
    expect(slot.completed).toBe(true);

    // The conversation is still open, so the parent can follow up on it — with
    // `answer` alone, as it would for a question.
    const followUp = await fake.agentToolsManager.execute(
      CHILD,
      'tc-follow-up',
      { answer: 'and now the tests' },
      PARENT,
      RUN,
      'thread-1',
    );
    expect(String(followUp.content)).toBe('second pass: and now the tests');

    const childRequests = fake.requests.filter(r => r.agentId === CHILD_AGENT);
    expect(childRequests).toHaveLength(3);
    const third = childRequests[2].history;
    // The whole finished conversation is still there, plus the follow-up.
    expect(third).toHaveLength(5);
    expect(third[3]).toMatchObject({ role: 'assistant', content: 'done with main' });
    expect(third[4]).toEqual({ role: 'user', content: 'and now the tests' });
    // The task was not sent again for the follow-up either.
    expect(JSON.stringify(third).split(TASK).length - 1).toBe(1);

    // Still open, still the same handle, and still takeable after the follow-up.
    const after = fake.delegationMemory.openUnder(PARENT);
    expect(after).toHaveLength(1);
    expect(after[0].handle).toBe('d1');
    expect(after[0].completed).toBe(true);
    expect(after[0].questions).toBe(1);
  });
});

// ---------------------------------------------------------------------------

describe('agent tool: answered-handle error paths are tool errors, never a crash', () => {
  const answerWith = (fake: FakeContainerHarness, args: Record<string, unknown>) =>
    fake.agentToolsManager.execute(CHILD, 'tc-answer', args, PARENT, RUN, 'thread-1');

  const errorOf = (message: { content: unknown }): string => {
    const parsed = JSON.parse(String(message.content));
    expect(typeof parsed.error).toBe('string');
    return parsed.error;
  };

  test('an unknown handle', async () => {
    const fake = harness(askThenFinish());
    await delegate(fake);

    const result = await answerWith(fake, { answer: 'main', conversation: 'd7' });

    expect(result.role).toBe('tool');
    const error = errorOf(result);
    expect(error).toContain('unknown conversation handle "d7"');
    // The real conversation was not disturbed by the failed lookup.
    expect(fake.delegationMemory.openUnder(PARENT)).toHaveLength(1);
  });

  test('a closed handle', async () => {
    const fake = harness(askThenFinish());
    await delegate(fake);
    const frameId = fake.delegationMemory.openUnder(PARENT)[0].childFrameId;
    fake.delegationMemory.close(frameId, 'superseded');

    const error = errorOf(await answerWith(fake, { answer: 'main', conversation: 'd1' }));

    expect(error).toContain('closed');
    expect(error).toContain('superseded');
    expect(error).toContain('start a new delegation with task');
    // No silent fresh start: the child was never called again.
    expect(fake.requests).toHaveLength(1);
  });

  test('a handle that is already in flight', async () => {
    const fake = harness(askThenFinish());
    await delegate(fake);
    // Somebody else is answering it right now.
    fake.delegationMemory.take(PARENT, 'd1');

    const error = errorOf(await answerWith(fake, { answer: 'main', conversation: 'd1' }));

    expect(error).toContain('already in flight');
    expect(fake.requests).toHaveLength(1);
  });

  test('a handle past its TTL', async () => {
    const fake = harness(askThenFinish());
    await delegate(fake);
    const slot = fake.delegationMemory.openUnder(PARENT)[0];
    slot.updatedAt = Date.now() - DELEGATION_TTL_MS - 60_000;

    const error = errorOf(await answerWith(fake, { answer: 'main', conversation: 'd1' }));

    expect(error).toContain('expired');
    expect(error).toContain('30 minutes');
    expect(fake.requests).toHaveLength(1);
    // The stale conversation is gone rather than left to be answered later.
    expect(fake.delegationMemory.openUnder(PARENT)).toEqual([]);
  });

  test('no handle with two conversations open is refused with the handles and their questions', async () => {
    const fake = harness(request => {
      const task = String(request.history[0].content);
      const asked = request.history.some(m => m.role === 'assistant');
      if (!asked) {
        return [toolCallsChunk([{ id: 'ask-1', name: 'ask_parent', args: { question: `question for ${task}` } }])];
      }
      return [textChunk('done')];
    });
    await delegate(fake, 'first task', 'tc-1');
    await delegate(fake, 'second task', 'tc-2');

    const error = errorOf(await answerWith(fake, { answer: 'main' }));

    expect(error).toContain('2 conversations are open');
    expect(error).toContain('d1');
    expect(error).toContain('d2');
    expect(error).toContain('question for first task');
    expect(error).toContain('question for second task');
    expect(fake.delegationMemory.openUnder(PARENT)).toHaveLength(2);
  });

  test('an answer with no open conversation at all', async () => {
    const fake = harness(askThenFinish());

    const error = errorOf(await answerWith(fake, { answer: 'main' }));

    expect(error).toContain('no open conversation');
    expect(error).toContain('start a new delegation with task');
  });

  test('a handle without an answer, and neither task nor answer, are refused', async () => {
    const fake = harness(askThenFinish());
    await delegate(fake);

    const handleOnly = errorOf(await answerWith(fake, { conversation: 'd1' }));
    expect(handleOnly).toContain('without an "answer"');

    const nothing = errorOf(await answerWith(fake, {}));
    expect(nothing).toContain('needs either "task"');
    // Neither call created a delegation or consumed the open conversation.
    expect(fake.delegationMemory.openUnder(PARENT)).toHaveLength(1);
    expect(fake.requests).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------

describe('agent tool: a resumed child that suspends for human approval', () => {
  test('the handle is closed, the approval suspension is unchanged, and a frame row is written', async () => {
    const fake = harness(request => {
      const asked = request.history.some(m => m.role === 'assistant');
      if (!asked) {
        return [toolCallsChunk([{ id: 'ask-1', name: 'ask_parent', args: { question: QUESTION } }])];
      }
      // Resumed with the answer: it wants to write a file, which needs a human.
      return [toolCallsChunk([{ id: 'tc-write', name: 'write_file', args: { path: 'workspace/out.txt', content: 'hi' } }])];
    });
    // Only write_file needs approval (ask_parent is read-only in the real manager).
    (fake.container as any).hillManager = {
      hilCheck: (calls: any[]) =>
        calls
          .filter(call => call.function?.name === 'write_file')
          .map(call => ({
            tool_call: call,
            requires_approval: true,
            approval_status: { approval: 'pending' },
            description: 'write a file',
          })),
    };

    const { payload } = await delegate(fake);
    const frameId = fake.delegationMemory.openUnder(PARENT)[0].childFrameId;
    expect(payload.conversation).toBe('d1');

    // The approval path is unchanged: it still suspends the parent, not the tool.
    await expect(
      fake.agentToolsManager.execute(CHILD, 'tc-answer', { answer: 'main' }, PARENT, RUN, 'thread-1'),
    ).rejects.toThrow(/suspended/);

    // A conversation the handle can no longer drive is tombstoned, never left
    // in flight and never silently restarted.
    expect(fake.delegationMemory.get(frameId)!.state).toBe('closed');
    expect(fake.delegationMemory.openUnder(PARENT)).toEqual([]);
    let message = '';
    try {
      fake.delegationMemory.take(PARENT, 'd1');
    } catch (err) {
      message = (err as Error).message;
    }
    // The handle still resolves — to "closed", not to fresh history.
    expect(message).toContain('closed');
  });
});

// ---------------------------------------------------------------------------

describe('agent tool: the advertised schema', () => {
  test('carries answer + conversation, has no `required` and no `anyOf` (provider compatibility)', async () => {
    const fake = harness(() => [textChunk('never called')]);

    const [tool] = await fake.agentToolsManager.getAgentAsToolDefinition([CHILD_AGENT]);
    const fn = (tool as any).function;

    expect(fn.name).toBe(CHILD);
    expect(Object.keys(fn.parameters.properties)).toContain('task');
    expect(Object.keys(fn.parameters.properties)).toContain('answer');
    expect(Object.keys(fn.parameters.properties)).toContain('conversation');
    expect(fn.parameters.properties.answer.type).toBe('string');
    expect(fn.parameters.properties.conversation.type).toBe('string');
    // The either/or rule is enforced at runtime, not by the JSON schema: some
    // OpenAI-compatible providers reject `anyOf`, and a hard `required: ['task']`
    // would make an `answer`-only call invalid.
    expect(fn.parameters.required).toBeUndefined();
    expect(JSON.stringify(fn.parameters)).not.toContain('anyOf');
    // The model is told what to do when its child asks.
    expect(fn.description).toContain('needs_input');
  });
});

// ---------------------------------------------------------------------------

describe('agent tool: the parent loop carries on through a question and through a tool error', () => {
  test('needs_input and an unknown handle are both ordinary tool results in the parent history', async () => {
    let parentCalls = 0;
    const fake = harness(request => {
      if (request.agentId === CHILD_AGENT) return askThenFinish()(request);
      parentCalls++;
      switch (parentCalls) {
        case 1:
          return [toolCallsChunk([{ id: 'tc-1', name: CHILD, args: { task: TASK } }])];
        case 2:
          // A wrong handle: the run must not die on it.
          return [toolCallsChunk([{ id: 'tc-2', name: CHILD, args: { answer: 'nope', conversation: 'd9' } }])];
        case 3:
          return [toolCallsChunk([{ id: 'tc-3', name: CHILD, args: { answer: 'main' } }])];
        default:
          return [textChunk('Parent is done.')];
      }
    });

    const parentFrame: AgentStackFrame = {
      frame_id: PARENT,
      agent_id: 'agent_A',
      history: [{ role: 'user', content: 'go' }],
      pending_approvals: [],
      status: 'running',
    };
    const input: RunAgentInput = {
      message: { role: 'user', content: 'go' },
      runId: RUN,
      threadId: 'thread-1',
      agentId: 'agent_A',
    };
    const loop = new AgentChatLoop(createContext(input, parentFrame), fake.container, 'agent_A');

    const result = await loop.execute();

    expect(result.status).toBe('completed');
    expect(result.history.at(-1)).toMatchObject({ role: 'assistant', content: 'Parent is done.' });

    const toolResults = toolResultsOf(result.history);
    // 1st call: the question with its handle.
    expect(JSON.parse(toolResults['tc-1'])).toMatchObject({ status: 'needs_input', conversation: 'd1', question: QUESTION });
    // 2nd call: a tool error the parent could read and move past.
    expect(JSON.parse(toolResults['tc-2']).error).toContain('unknown conversation handle "d9"');
    // 3rd call: the resumed child's result.
    expect(toolResults['tc-3']).toBe('done with main');

    expect(parentCalls).toBe(4);
    // The child still owns exactly one open conversation, on the handle it was given.
    const open = fake.delegationMemory.openUnder(PARENT);
    expect(open).toHaveLength(1);
    expect(open[0].handle).toBe('d1');
    expect(open[0].completed).toBe(true);
  });
});
