import { describe, test, expect } from 'bun:test';
import type { AgentStackFrame } from '../types';
import {
  DELEGATION_TTL_MS,
  MAX_ANSWERED,
  DelegationMemory,
  DelegationMemoryError,
} from './delegation-memory';

const RUN = 'run-1';
const PARENT = 'parent-A';

/**
 * A child frame that ended its turn with an ask_parent call: the history holds
 * the task and the assistant message that asked, and nothing else.
 */
function childFrame(
  frameId: string,
  overrides: Partial<AgentStackFrame> = {},
): AgentStackFrame {
  return {
    frame_id: frameId,
    parent_frame_id: PARENT,
    answering_tool_call_id: `tc-${frameId}`,
    agent_id: 'agent_B',
    history: [
      { role: 'user', content: `task for ${frameId}` },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: `ask-${frameId}`,
            type: 'function',
            function: { name: 'ask_parent', arguments: JSON.stringify({ question: `question from ${frameId}` }) },
          },
        ],
      } as any,
    ],
    pending_approvals: [],
    status: 'suspended',
    pending_question: { question: `question from ${frameId}` },
    ...overrides,
  };
}

/** park → take → repark/complete helper: the common lifecycle in one call. */
function park(memory: DelegationMemory, frame: AgentStackFrame, now: number, runId: string = RUN) {
  return memory.park(frame, frame.pending_question?.question ?? 'q', {
    runId,
    questionToolCallId: `ask-${frame.frame_id}`,
    now,
  });
}

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(DelegationMemoryError);
    return (err as DelegationMemoryError).code;
  }
  throw new Error('expected a DelegationMemoryError');
}

describe('DelegationMemory lifecycle', () => {
  test('park stores the frame and returns the first handle for that parent frame', () => {
    const memory = new DelegationMemory();
    const frame = childFrame('child-1');

    const slot = park(memory, frame, 1_000);

    expect(slot.handle).toBe('d1');
    expect(slot.childFrameId).toBe('child-1');
    expect(slot.agentId).toBe('agent_B');
    expect(slot.state).toBe('open');
    expect(slot.completed).toBe(false);
    expect(slot.questions).toBe(1);
    expect(slot.questionToolCallId).toBe('ask-child-1');
    // The history is frozen: the slot owns its own array.
    expect(slot.history).not.toBe(frame.history);
    expect(slot.frame.history).toBe(slot.history);
    expect(slot.history).toHaveLength(2);
    expect(memory.get('child-1')).toBe(slot);
    expect(memory.isCompletedOpen('child-1')).toBe(false);
  });

  test('park refuses a frame with no parent_frame_id', () => {
    const memory = new DelegationMemory();
    const topLevel = childFrame('child-1', { parent_frame_id: undefined });

    expect(() => park(memory, topLevel, 1_000)).toThrow(/parent_frame_id/);
    expect(memory.size()).toBe(0);
  });

  test('answer: take marks the conversation in flight and hands back the parked history', () => {
    const memory = new DelegationMemory();
    const frame = childFrame('child-1');
    park(memory, frame, 1_000);

    const taken = memory.take(PARENT, 'd1', { now: 2_000 });

    expect(taken.state).toBe('in-flight');
    expect(taken.updatedAt).toBe(2_000);
    expect(taken.history).toHaveLength(2);
    // No longer available to the parent while the child is running.
    expect(memory.openUnder(PARENT)).toEqual([]);
  });

  test('a second take of an in-flight conversation is refused, never a fresh start', () => {
    const memory = new DelegationMemory();
    park(memory, childFrame('child-1'), 1_000);
    memory.take(PARENT, 'd1', { now: 2_000 });

    let message = '';
    try {
      memory.take(PARENT, 'd1', { now: 3_000 });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(codeOf(() => memory.take(PARENT, 'd1', { now: 4_000 }))).toBe('conversation-in-flight');
    expect(message).toContain('d1');
    expect(message).toContain('in flight');
    // The slot was not reset to a fresh conversation.
    expect(memory.get('child-1')!.state).toBe('in-flight');
    expect(memory.get('child-1')!.history).toHaveLength(2);
  });

  test('repark keeps the handle when the child asks again', () => {
    const memory = new DelegationMemory();
    park(memory, childFrame('child-1'), 1_000);
    memory.take(PARENT, 'd1', { now: 2_000 });

    const askedAgain = childFrame('child-1', {
      history: [
        { role: 'user', content: 'task for child-1' },
        { role: 'assistant', content: null, tool_calls: [] } as any,
        { role: 'tool', tool_call_id: 'ask-child-1', content: 'main' },
        { role: 'assistant', content: null, tool_calls: [] } as any,
      ],
    });
    const slot = memory.repark(askedAgain, 'And which remote?', { questionToolCallId: 'ask-2', now: 3_000 });

    expect(slot.handle).toBe('d1');
    expect(slot.state).toBe('open');
    expect(slot.questions).toBe(2);
    expect(slot.question).toBe('And which remote?');
    expect(slot.history).toHaveLength(4);
    expect(slot.createdAt).toBe(1_000);
    expect(slot.updatedAt).toBe(3_000);
    // Taking it again works on the same handle.
    expect(memory.take(PARENT, 'd1', { now: 4_000 }).question).toBe('And which remote?');
  });

  test('repark without a parked conversation is an error, not a silent new slot', () => {
    const memory = new DelegationMemory();
    expect(() => memory.repark(childFrame('child-1'), 'q')).toThrow(DelegationMemoryError);
    expect(memory.size()).toBe(0);
  });

  test('close turns the handle into a tombstone: closed, never unknown or fresh', () => {
    const memory = new DelegationMemory();
    park(memory, childFrame('child-1'), 1_000);

    expect(memory.close('child-1', 'superseded')).toBe(true);
    expect(memory.get('child-1')!.state).toBe('closed');
    expect(memory.get('child-1')!.closeReason).toBe('superseded');
    expect(memory.openUnder(PARENT)).toEqual([]);

    let message = '';
    try {
      memory.take(PARENT, 'd1', { now: 2_000 });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(codeOf(() => memory.take(PARENT, 'd1', { now: 2_000 }))).toBe('conversation-closed');
    expect(message).toContain('closed');
    expect(message).toContain('start a new delegation with task');
    expect(message).toContain('superseded');
    expect(memory.close('no-such-frame')).toBe(false);
  });

  test('an unknown handle is refused with its own error', () => {
    const memory = new DelegationMemory();
    park(memory, childFrame('child-1'), 1_000);

    expect(codeOf(() => memory.take(PARENT, 'd7'))).toBe('unknown-conversation');
    // Handles are per parent frame: another parent frame cannot reach this one.
    expect(codeOf(() => memory.take('parent-other', 'd1'))).toBe('unknown-conversation');
  });

  test('releaseRun empties the run and leaves other runs untouched', () => {
    const memory = new DelegationMemory();
    park(memory, childFrame('child-1'), 1_000, 'run-1');
    park(memory, childFrame('child-2'), 1_000, 'run-1');
    park(memory, childFrame('child-3', { parent_frame_id: 'parent-B' }), 1_000, 'run-2');
    memory.close('child-2');

    expect(memory.size('run-1')).toBe(2);
    expect(memory.releaseRun('run-1')).toBe(2);

    expect(memory.size('run-1')).toBe(0);
    expect(memory.size('run-2')).toBe(1);
    expect(memory.get('child-1')).toBeUndefined();
    expect(codeOf(() => memory.take(PARENT, 'd1'))).toBe('unknown-conversation');
    expect(memory.take('parent-B', 'd1', { now: 2_000 }).childFrameId).toBe('child-3');
    // Releasing an unknown run is a no-op.
    expect(memory.releaseRun('run-nope')).toBe(0);
  });

  test('sweep drops conversations past the TTL and only those', () => {
    const memory = new DelegationMemory();
    park(memory, childFrame('child-old'), 0);
    park(memory, childFrame('child-new', { parent_frame_id: 'parent-B' }), DELEGATION_TTL_MS);

    expect(DELEGATION_TTL_MS).toBe(30 * 60_000);
    // Exactly at the TTL is still alive: the clock is strict.
    expect(memory.sweep(DELEGATION_TTL_MS)).toBe(0);
    expect(memory.sweep(DELEGATION_TTL_MS + 1)).toBe(1);

    expect(memory.get('child-old')).toBeUndefined();
    expect(memory.get('child-new')).toBeDefined();
  });

  test('take after the TTL fails with an expired error instead of resuming stale history', () => {
    const memory = new DelegationMemory();
    park(memory, childFrame('child-1'), 0);

    const code = codeOf(() => memory.take(PARENT, 'd1', { now: DELEGATION_TTL_MS + 1 }));
    expect(code).toBe('conversation-expired');
    expect(memory.get('child-1')).toBeUndefined();
  });
});

describe('DelegationMemory isolation', () => {
  test('12 parallel parks under one parent frame: 12 handles, 12 histories, no cross-talk', () => {
    const memory = new DelegationMemory();
    const frames = Array.from({ length: 12 }, (_, i) => childFrame(`child-${i}`));

    const slots = frames.map(frame => park(memory, frame, 1_000));

    const handles = slots.map(slot => slot.handle);
    expect(new Set(handles).size).toBe(12);
    expect(handles).toEqual(Array.from({ length: 12 }, (_, i) => `d${i + 1}`));

    // Every slot owns its own history array, and the content is its own task.
    const histories = slots.map(slot => slot.history);
    expect(new Set(histories).size).toBe(12);
    for (let i = 0; i < 12; i++) {
      expect(slots[i].history[0]).toEqual({ role: 'user', content: `task for child-${i}` });
      expect(slots[i].history).toHaveLength(2);
    }

    // Taking one leaves the other 11 untouched.
    const taken = memory.take(PARENT, 'd5', { now: 2_000 });
    expect(taken.childFrameId).toBe('child-4');
    expect(taken.history[0]).toEqual({ role: 'user', content: 'task for child-4' });
    expect(taken.state).toBe('in-flight');

    const remaining = memory.openUnder(PARENT);
    expect(remaining).toHaveLength(11);
    for (const slot of remaining) {
      expect(slot.state).toBe('open');
      expect(slot.updatedAt).toBe(1_000);
      expect(slot.history).toHaveLength(2);
      expect(slot.history[0]).toEqual({ role: 'user', content: `task for ${slot.childFrameId}` });
    }

    // Appending the answer to the taken history touches nothing else.
    taken.history.push({ role: 'tool', tool_call_id: 'ask-child-4', content: 'main' });
    for (const slot of remaining) {
      expect(slot.history).toHaveLength(2);
    }
  });

  test('a nested child gets its own handle namespace', () => {
    const memory = new DelegationMemory();
    // parent-A → child-B, and child-B → grandchild-C.
    const nested = childFrame('child-B');
    const grandchild = childFrame('grandchild-C', { parent_frame_id: 'child-B', agent_id: 'agent_C' });

    const outer = park(memory, nested, 1_000);
    const inner = park(memory, grandchild, 1_000);

    expect(outer.handle).toBe('d1');
    expect(inner.handle).toBe('d1');
    expect(outer.childFrameId).toBe('child-B');
    expect(inner.childFrameId).toBe('grandchild-C');

    // Both d1s resolve independently, to their own history.
    const takenOuter = memory.take(PARENT, 'd1', { now: 2_000 });
    const takenInner = memory.take('child-B', 'd1', { now: 2_000 });
    expect(takenOuter.childFrameId).toBe('child-B');
    expect(takenInner.childFrameId).toBe('grandchild-C');
    expect(takenOuter.history).not.toBe(takenInner.history);
    expect(takenOuter.history[0]).toEqual({ role: 'user', content: 'task for child-B' });
    expect(takenInner.history[0]).toEqual({ role: 'user', content: 'task for grandchild-C' });

    // A second child parked under the nested parent continues its own numbering.
    const sibling = park(memory, childFrame('grandchild-D', { parent_frame_id: 'child-B', agent_id: 'agent_C' }), 3_000);
    expect(sibling.handle).toBe('d2');
  });
});

describe('DelegationMemory handle-less take', () => {
  test('exactly one open conversation under the parent frame resolves without a handle', () => {
    const memory = new DelegationMemory();
    park(memory, childFrame('child-1'), 1_000);

    const taken = memory.take(PARENT, undefined, { now: 2_000 });
    expect(taken.childFrameId).toBe('child-1');
    expect(taken.handle).toBe('d1');
  });

  test('two open conversations are refused with the handles and question excerpts', () => {
    const memory = new DelegationMemory();
    memory.park(childFrame('child-1'), 'Which branch should I target here?', { runId: RUN, now: 1_000 });
    memory.park(childFrame('child-2', { agent_id: 'agent_C' }), 'Should I overwrite the existing file?', {
      runId: RUN,
      now: 1_000,
    });

    let message = '';
    try {
      memory.take(PARENT, undefined, { now: 2_000 });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(codeOf(() => memory.take(PARENT, undefined, { now: 2_000 }))).toBe('ambiguous-conversation');
    expect(message).toContain('d1');
    expect(message).toContain('d2');
    expect(message).toContain('Which branch should I target here?');
    expect(message).toContain('Should I overwrite the existing file?');
    // Nothing was taken by the failed attempt.
    expect(memory.openUnder(PARENT)).toHaveLength(2);
  });

  test('the ambiguity error is scoped to the child agent when one is named', () => {
    const memory = new DelegationMemory();
    memory.park(childFrame('child-1'), 'Which branch?', { runId: RUN, now: 1_000 });
    memory.park(childFrame('child-2'), 'And which remote?', { runId: RUN, now: 1_000 });

    // Two conversations with the SAME agent: still ambiguous.
    expect(codeOf(() => memory.take(PARENT, undefined, { agentId: 'agent_B', now: 2_000 }))).toBe(
      'ambiguous-conversation',
    );

    // Naming a different agent resolves to the only one of that agent.
    memory.park(childFrame('child-3', { agent_id: 'agent_C' }), 'Which colour?', { runId: RUN, now: 1_000 });
    const taken = memory.take(PARENT, undefined, { agentId: 'agent_C', now: 2_000 });
    expect(taken.childFrameId).toBe('child-3');
    expect(memory.openUnder(PARENT)).toHaveLength(2);
  });

  test('no open conversation is its own error, not an ambiguity', () => {
    const memory = new DelegationMemory();
    expect(codeOf(() => memory.take(PARENT, undefined))).toBe('no-open-conversation');

    park(memory, childFrame('child-1'), 1_000);
    memory.take(PARENT, 'd1', { now: 2_000 });
    expect(codeOf(() => memory.take(PARENT, undefined, { now: 3_000 }))).toBe('no-open-conversation');
  });
});

describe('DelegationMemory finished-but-open retention', () => {
  test('a completed child keeps its conversation open and is still takeable', () => {
    const memory = new DelegationMemory();
    park(memory, childFrame('child-1'), 1_000);
    memory.take(PARENT, 'd1', { now: 2_000 });

    const completedFrame = childFrame('child-1', {
      status: 'completed',
      history: [{ role: 'user', content: 'task for child-1' }, { role: 'assistant', content: 'all done' }],
    });
    const slot = memory.markCompleted(completedFrame, { now: 3_000 });

    expect(slot!.completed).toBe(true);
    expect(slot!.state).toBe('open');
    expect(slot!.handle).toBe('d1');
    expect(memory.isCompletedOpen('child-1')).toBe(true);
    expect(memory.openUnder(PARENT)).toHaveLength(1);

    // Following up works on the same handle, and clears the finished flag.
    const followedUp = memory.take(PARENT, 'd1', { now: 4_000 });
    expect(followedUp.completed).toBe(false);
    expect(memory.isCompletedOpen('child-1')).toBe(false);
    expect(followedUp.history.at(-1)).toEqual({ role: 'assistant', content: 'all done' });
  });

  test('markCompleted on a child that never asked is a no-op', () => {
    const memory = new DelegationMemory();
    expect(memory.markCompleted(childFrame('child-1'))).toBeUndefined();
    expect(memory.size()).toBe(0);
  });

  test(`at most MAX_ANSWERED (${MAX_ANSWERED}) finished conversations are retained per run`, () => {
    expect(MAX_ANSWERED).toBeLessThanOrEqual(32);
    const memory = new DelegationMemory();

    const total = MAX_ANSWERED + 3;
    for (let i = 0; i < total; i++) {
      const frame = childFrame(`child-${i}`);
      park(memory, frame, i);
      memory.take(PARENT, `d${i + 1}`, { now: i });
      memory.markCompleted(childFrame(`child-${i}`, { status: 'completed' }), { now: i + 1 });
    }

    const finished = [...Array(total).keys()].filter(i => memory.isCompletedOpen(`child-${i}`));
    expect(finished).toHaveLength(MAX_ANSWERED);
    // The oldest ones were evicted; the newest are still open.
    expect(memory.get('child-0')).toBeUndefined();
    expect(memory.get('child-2')).toBeUndefined();
    expect(memory.isCompletedOpen(`child-${total - 1}`)).toBe(true);
    expect(memory.size()).toBe(MAX_ANSWERED);
  });

  test('the retention guard is per run: another run keeps its own finished conversations', () => {
    const memory = new DelegationMemory({ maxAnswered: 2 });

    for (let i = 0; i < 3; i++) {
      park(memory, childFrame(`child-${i}`), i, 'run-1');
      memory.take(PARENT, `d${i + 1}`, { now: i });
      memory.markCompleted(childFrame(`child-${i}`, { status: 'completed' }), { now: i + 1 });
    }
    park(memory, childFrame('child-other', { parent_frame_id: 'parent-B' }), 0, 'run-2');
    memory.take('parent-B', 'd1', { now: 1 });
    memory.markCompleted(childFrame('child-other', { parent_frame_id: 'parent-B', status: 'completed' }), { now: 2 });

    expect(memory.isCompletedOpen('child-other')).toBe(true);
    expect([...Array(3).keys()].filter(i => memory.isCompletedOpen(`child-${i}`))).toHaveLength(2);
  });
});
