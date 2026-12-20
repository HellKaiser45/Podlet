import { describe, test, expect, afterAll } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import agentsRoutes from './api-routes/agents-routes';
import { chatRoutes } from './server';
import { AgentEventStream } from './stream_handler';
import type AppContainer from './runtime';

const tmpRoot = await mkdtemp(join(import.meta.dir, '.agents-routes-test-'));

afterAll(async () => {
  await rm(tmpRoot, { recursive: true, force: true });
});

function makeAgent(agentId: string, subAgents?: string[]) {
  return {
    agentId,
    agentDescription: `${agentId} description`,
    model: 'test-model',
    system_prompt: 'prompt.md',
    ...(subAgents ? { subAgents } : {}),
  };
}

function makeHarness() {
  const agents: Record<string, ReturnType<typeof makeAgent>> = {
    A: makeAgent('A', ['A-sub']),
    'A-sub': makeAgent('A-sub', ['A-sub-deep']),
    'A-sub-deep': makeAgent('A-sub-deep'),
    B: makeAgent('B'),
  };
  const agentManager = {
    agents,
    async delete(agentId: string) {
      if (!agents[agentId]) throw new Error('Agent not found: ' + agentId);
      delete agents[agentId];
    },
    async update(agentId: string, patch: Record<string, any>) {
      const existing = agents[agentId];
      if (!existing) throw new Error('Agent not found: ' + agentId);
      if (patch.agentId && patch.agentId !== agentId) {
        const renamed = { ...existing, ...patch };
        delete agents[agentId];
        agents[patch.agentId] = renamed;
        return renamed;
      }
      const updated = { ...existing, ...patch };
      agents[agentId] = updated;
      return updated;
    },
  };
  let streamCounter = 0;
  const container = {
    initConfig: { podletDir: tmpRoot },
    eventManager: {} as Record<string, AgentEventStream>,
    agentManager,
    orchestrator: {
      executeAgent: async () => ({ status: 'suspended' }),
    },
  } as unknown as AppContainer;
  const app = agentsRoutes(container);
  const addStream = (runId: string, agentId?: string) => {
    const stream = new AgentEventStream(
      join(tmpRoot, `stream-${streamCounter++}.log`),
      5000,
      agentId,
    );
    container.eventManager[runId] = stream;
    return stream;
  };
  const deleteAgent = (agentId: string) =>
    app.handle(
      new Request(`http://localhost/agents/${agentId}`, { method: 'DELETE' }),
    );
  const renameAgent = (agentId: string, newAgentId: string) =>
    app.handle(
      new Request(`http://localhost/agents/${agentId}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ agentId: newAgentId }),
      }),
    );
  return { container, agents, app, addStream, deleteAgent, renameAgent };
}

describe('DELETE /agents/:agentId stream lock is per-agent', () => {
  test('deleting an unrelated agent succeeds while another agent streams', async () => {
    const { agents, addStream, deleteAgent } = makeHarness();
    addStream('run-A', 'A');

    const res = await deleteAgent('B');

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, removedFrom: [] });
    expect(agents.B).toBeUndefined();
  });

  test('deleting the streaming agent returns 409 naming the run', async () => {
    const { addStream, deleteAgent } = makeHarness();
    addStream('run-A', 'A');

    const res = await deleteAgent('A');

    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("Cannot delete agent 'A'");
    expect(body.error).toContain("a run of agent 'A' is active");
    expect(body.error).toContain('run-A');
  });

  test('deleting a sub-agent of the streaming agent returns 409', async () => {
    const { addStream, deleteAgent } = makeHarness();
    addStream('run-A', 'A');

    for (const sub of ['A-sub', 'A-sub-deep']) {
      const res = await deleteAgent(sub);
      expect(res.status).toBe(409);
      const body = (await res.json()) as { error: string };
      expect(body.error).toContain(`Cannot delete agent '${sub}'`);
      expect(body.error).toContain("a run of agent 'A' is active");
      expect(body.error).toContain('run-A');
    }
  });
});

describe('PUT /agents/:agentId rename shares the per-agent lock', () => {
  test('renaming an unrelated agent succeeds while another agent streams', async () => {
    const { agents, addStream, renameAgent } = makeHarness();
    addStream('run-A', 'A');

    const res = await renameAgent('B', 'B2');

    expect(res.status).toBe(200);
    const body = (await res.json()) as { agentId: string };
    expect(body.agentId).toBe('B2');
    expect(agents.B).toBeUndefined();
    expect(agents.B2).toBeDefined();
  });

  test('renaming the streaming agent or its sub-agent returns 409', async () => {
    const { addStream, renameAgent } = makeHarness();
    addStream('run-A', 'A');

    for (const [target, newId] of [
      ['A', 'A2'],
      ['A-sub', 'Asub2'],
    ] as const) {
      const res = await renameAgent(target, newId);
      expect(res.status).toBe(409);
      const body = (await res.json()) as { error: string };
      expect(body.error).toContain(`Cannot rename agent '${target}'`);
      expect(body.error).toContain("a run of agent 'A' is active");
      expect(body.error).toContain('run-A');
    }
  });
});

describe('chat route records the root agentId on the stream', () => {
  test('records agentId at creation and on resume', async () => {
    const { container, app, addStream } = makeHarness();
    void addStream;
    const chatApp = chatRoutes(container);
    const postChat = (runId: string, agentId: string) =>
      chatApp.handle(
        new Request('http://localhost/chat', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            threadId: `thread-${runId}`,
            runId,
            agentId,
            message: { role: 'user', content: 'hello' },
          }),
        }),
      );

    const first = await postChat('run-created', 'A');
    await first.body?.cancel().catch(() => {});
    const stream = container.eventManager['run-created'];
    expect(stream).toBeDefined();
    expect(stream.agentId).toBe('A');

    const resumed = await postChat('run-created', 'B');
    await resumed.body?.cancel().catch(() => {});
    expect(container.eventManager['run-created']).toBe(stream);
    expect(stream.agentId).toBe('B');
  });
});
