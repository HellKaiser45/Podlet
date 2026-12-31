import { describe, test, expect, afterAll } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { agentDef, makeFakeContainer, type FakeContainerHarness } from './test-support/fake-container';
import { AgentOrchestrator } from './orchestrator';
import type { AgentStackFrame, RunAgentInput } from './types';

const tmpRoot = await mkdtemp(join(import.meta.dir, '.orchestrator-delegation-test-'));

afterAll(async () => {
  await rm(tmpRoot, { recursive: true, force: true });
});

const RUN = 'run-fake';
const PARENT = 'parent-frame-1';

const INPUT: RunAgentInput = {
  message: { role: 'user', content: 'go' },
  runId: RUN,
  threadId: 'thread-1',
  agentId: 'agent_A',
  // The resume path needs a decision; the leaf loop is stubbed out below.
  decision: {},
};

/**
 * A harness with the orchestrator's db and the agent loop swapped out: what is
 * under test here is only what `executeAgent` does to the delegation registry
 * when the turn ends.
 */
function harness(leaf: () => Promise<AgentStackFrame>): FakeContainerHarness {
  const fake = makeFakeContainer({
    podletDir: tmpRoot,
    agents: [agentDef('agent_A'), agentDef('agent_B')],
    runId: RUN,
    respond: () => [],
  });

  // A checkpoint exists, so the turn goes through `resume` → stubbed leaves.
  (fake.container as any).frameCRUD = {
    getByRunId: async () => ({ frame_id: 'db-frame-1' }),
    getByStatus: async () => [],
  };

  const orchestrator = new AgentOrchestrator(fake.container);
  orchestrator.restartLeaves = leaf;
  (fake.container as any).orchestrator = orchestrator;

  return fake;
}

/** Park one child conversation for `runId` under the parent frame. */
function parkConversation(fake: FakeContainerHarness, runId: string = RUN, childFrameId: string = 'child-1') {
  const frame: AgentStackFrame = {
    frame_id: childFrameId,
    parent_frame_id: PARENT,
    answering_tool_call_id: 'tc-delegate',
    agent_id: 'agent_B',
    history: [
      { role: 'user', content: 'task' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: `ask-${childFrameId}`, type: 'function', function: { name: 'ask_parent', arguments: '{"question":"Which branch?"}' } },
        ],
      } as any,
    ],
    pending_approvals: [],
    status: 'suspended',
    pending_question: { question: 'Which branch?' },
  };
  return fake.delegationMemory.park(frame, 'Which branch?', { runId, questionToolCallId: `ask-${childFrameId}` });
}

const leafFrame = (status: AgentStackFrame['status']): AgentStackFrame => ({
  frame_id: 'leaf-1',
  agent_id: 'agent_A',
  history: [
    { role: 'user', content: 'go' },
    { role: 'assistant', content: 'all done' },
  ],
  pending_approvals: [],
  status,
});

describe('orchestrator: delegation memory is turn-scoped', () => {
  test('a completed turn releases every conversation of that run and leaves other runs alone', async () => {
    const fake = harness(async () => leafFrame('completed'));
    parkConversation(fake, RUN, 'child-1');
    parkConversation(fake, RUN, 'child-2');
    parkConversation(fake, 'run-other', 'child-other');

    await fake.container.orchestrator.executeAgent(INPUT);

    expect(fake.delegationMemory.size(RUN)).toBe(0);
    expect(fake.delegationMemory.get('child-1')).toBeUndefined();
    expect(fake.delegationMemory.get('child-2')).toBeUndefined();
    // Another run's conversation is not ours to drop.
    expect(fake.delegationMemory.size('run-other')).toBe(1);
  });

  test('a failed turn releases them too', async () => {
    const fake = harness(async () => leafFrame('error'));
    parkConversation(fake);

    await fake.container.orchestrator.executeAgent(INPUT);

    expect(fake.delegationMemory.size(RUN)).toBe(0);
  });

  test('a human-approval pause keeps them: the handles must still resolve after the db resume', async () => {
    const fake = harness(async () => leafFrame('suspended'));
    const slot = parkConversation(fake);

    const result = await fake.container.orchestrator.executeAgent(INPUT);

    expect(result.status).toBe('suspended');
    expect(fake.delegationMemory.size(RUN)).toBe(1);
    // Still open and still answerable on its handle.
    expect(fake.delegationMemory.openUnder(PARENT).map(s => s.handle)).toEqual([slot.handle]);
    expect(fake.delegationMemory.take(PARENT, slot.handle).childFrameId).toBe('child-1');
  });

  test('a turn that throws releases them before the error propagates', async () => {
    const fake = harness(async () => {
      throw new Error('boom');
    });
    parkConversation(fake);

    await expect(fake.container.orchestrator.executeAgent(INPUT)).rejects.toThrow('boom');

    expect(fake.delegationMemory.size(RUN)).toBe(0);
  });
});
