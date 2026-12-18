import { describe, test, expect, afterAll } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createDB } from '../db/db';
import { RunsStore } from './runs-store';
import { EventStore } from './event-store';
import { HistoryCRUDClient } from '../db/db_history_client';
import { FrameCRUDClient } from '../db/db_client';
import { AgentOrchestrator } from '../orchestrator';
import { AgentEventStream } from '../stream_handler';
import { cliRoutes } from './routes';
import type AppContainer from '../runtime';
import type { RunAgentInput } from '../types';
import type { CliEvent } from '@podlet/types';

const tmpRoot = await mkdtemp(join(import.meta.dir, '.routes-test-'));

afterAll(async () => {
  await rm(tmpRoot, { recursive: true, force: true });
});

function makeHarness(overrides: { executeAgent?: (input: RunAgentInput) => Promise<any> } = {}) {
  const db = createDB('', ':memory:');
  const runsStore = new RunsStore(db);
  const eventStore = new EventStore(db);
  const historyManager = new HistoryCRUDClient(db);
  const frameCRUD = new FrameCRUDClient(db);
  const container = {
    initConfig: { podletDir: tmpRoot },
    runsStore,
    eventStore,
    historyManager,
    frameCRUD,
    eventManager: {} as Record<string, AgentEventStream>,
    orchestrator: {
      executeAgent: overrides.executeAgent ?? (async () => ({ status: 'completed' })),
    },
  } as unknown as AppContainer;
  const app = cliRoutes(container);
  return { container, app, runsStore, eventStore, historyManager, frameCRUD };
}

async function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error('Condition not met in time');
    await Bun.sleep(10);
  }
}

const postRun = (app: ReturnType<typeof cliRoutes>, body: unknown, idempotencyKey?: string) =>
  app.handle(
    new Request('http://localhost/v1/runs', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
      },
      body: JSON.stringify(body),
    }),
  );

describe('POST /v1/runs idempotency', () => {
  test('same key + same payload replays the original run with a header', async () => {
    const { app } = makeHarness();
    const body = { prompt: 'hello', agentId: 'agent-1' };

    const first = await postRun(app, body, 'key-1');
    expect(first.status).toBe(202);
    const firstBody = (await first.json()) as { runId: string; sessionId: string };
    expect(firstBody.runId).toBeTruthy();
    expect(firstBody.sessionId).toBeTruthy();
    expect(first.headers.get('idempotency-replayed')).toBeNull();

    const second = await postRun(app, body, 'key-1');
    expect(second.status).toBe(202);
    expect(second.headers.get('idempotency-replayed')).toBe('true');
    expect(await second.json()).toEqual(firstBody);
  });

  test('same key + different payload returns 409', async () => {
    const { app } = makeHarness();

    const first = await postRun(app, { prompt: 'hello' }, 'key-2');
    expect(first.status).toBe(202);

    const conflict = await postRun(app, { prompt: 'different' }, 'key-2');
    expect(conflict.status).toBe(409);
    const body = (await conflict.json()) as { message: string };
    expect(body.message).toMatch(/Idempotency-Key/);
  });

  test('interactive flag is plumbed as headless/canClientAnswer on the run input', async () => {
    const inputs: RunAgentInput[] = [];
    const { app, runsStore } = makeHarness({
      executeAgent: async (input) => {
        inputs.push(input);
        return { status: 'completed' };
      },
    });

    const res = await postRun(app, {
      prompt: 'hi',
      agentId: 'agent-1',
      interactive: true,
      approvalMode: 'ask',
    });
    expect(res.status).toBe(202);
    const { runId } = (await res.json()) as { runId: string };

    await waitFor(() => inputs.length === 1);
    expect(inputs[0].headless).toBe(false);
    expect(inputs[0].canClientAnswer).toBe(true);
    expect(inputs[0].approvalMode).toBe('ask');
    expect(inputs[0].source).toBe('api');
    expect(inputs[0].runRecordId).toBe(runId);

    const record = await runsStore.getRun(runId);
    expect(record!.source).toBe('api');

    const res2 = await postRun(app, { prompt: 'hi', agentId: 'agent-1' });
    expect(res2.status).toBe(202);
    await waitFor(() => inputs.length === 2);
    expect(inputs[1].headless).toBe(true);
    expect(inputs[1].canClientAnswer).toBe(false);
  });
});

describe('POST /v1/runs/:id/decision', () => {
  test('resumes a blocked run, emits approval_resolved, and finishes it', async () => {
    const { container, app, runsStore, eventStore, frameCRUD, historyManager } = makeHarness();

    // Real orchestrator with the loop swapped out: only the decision/resume
    // bookkeeping and event emission run.
    const orchestrator = new AgentOrchestrator(container);
    orchestrator.restartLeaves = async () => ({
      frame_id: 'frame-2',
      agent_id: 'agent-1',
      history: [
        { role: 'user', content: 'write a file' },
        { role: 'assistant', content: 'done' },
      ],
      pending_approvals: [],
      status: 'completed',
    });
    container.orchestrator = orchestrator;

    await runsStore.createRun({
      runId: 'run-blocked',
      sessionId: 'session-1',
      agentId: 'agent-1',
      source: 'api',
    });
    await runsStore.transitionRun('run-blocked', 'blocked', { waitingFor: 'permission' });

    await frameCRUD.create({
      frame_id: 'frame-1',
      agent_id: 'agent-1',
      history: [{ role: 'user', content: 'write a file' }],
      pending_approvals: [
        {
          tool_call: {
            id: 'tc-1',
            type: 'function',
            function: { name: 'write_file', arguments: '{}' },
          },
          requires_approval: true,
          approval_status: { approval: 'pending' },
          description: 'write a file',
        },
      ],
      status: 'suspended',
    }, 'session-1');

    const session = new AgentEventStream(join(tmpRoot, 'session-1.log'));
    session.setStatus('suspended');
    container.eventManager['session-1'] = session;

    const res = await app.handle(
      new Request('http://localhost/v1/runs/run-blocked/decision', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision: { 'tc-1': { approved: true } } }),
      }),
    );
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ runId: 'run-blocked', sessionId: 'session-1' });

    await waitFor(async () => (await runsStore.getRun('run-blocked'))?.state === 'done');

    const events = await eventStore.readEventsSince('run-blocked', 0);
    const resolved = events.find((e) => e.type === 'approval_resolved') as
      | Extract<CliEvent, { type: 'approval_resolved' }>
      | undefined;
    expect(resolved).toBeDefined();
    expect(resolved!.toolCallId).toBe('tc-1');
    expect(resolved!.decision).toBe('approved');
    expect(resolved!.source).toBe('ui');

    const finished = events.find((e) => e.type === 'run_finished') as
      | Extract<CliEvent, { type: 'run_finished' }>
      | undefined;
    expect(finished).toBeDefined();
    expect(finished!.status.state).toBe('done');
    expect(finished!.result?.result).toBe('done');
  });

  test('409 when the run is not blocked and 404 for an unknown run', async () => {
    const { app, runsStore } = makeHarness();
    await runsStore.createRun({
      runId: 'run-working',
      sessionId: 'session-2',
      agentId: 'agent-1',
      source: 'api',
    });

    const notBlocked = await app.handle(
      new Request('http://localhost/v1/runs/run-working/decision', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision: {} }),
      }),
    );
    expect(notBlocked.status).toBe(409);

    const missing = await app.handle(
      new Request('http://localhost/v1/runs/does-not-exist/decision', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision: {} }),
      }),
    );
    expect(missing.status).toBe(404);
  });
});

describe('GET /v1/runs/:id/events', () => {
  function parseSseData(text: string): CliEvent[] {
    return text
      .split('\n\n')
      .map((frame) => frame.split('\n').filter((line) => line.startsWith('data:')))
      .filter((lines) => lines.length > 0)
      .map((lines) => JSON.parse(lines.map((line) => line.slice(5).trimStart()).join('\n')));
  }

  test('replays stored events after since and closes for a finished run', async () => {
    const { app, runsStore, eventStore } = makeHarness();
    await runsStore.createRun({
      runId: 'run-done',
      sessionId: 'session-3',
      agentId: 'agent-1',
      source: 'api',
    });
    const result = {
      subtype: 'success' as const,
      isError: false,
      result: 'ok',
      stopReason: 'end_turn',
      numTurns: 1,
      usage: {},
    };
    await eventStore.appendEvent('run-done', 'run_started', { agentId: 'agent-1', sessionId: 'session-3' });
    await eventStore.appendEvent('run-done', 'tool_started', { toolCallId: 'tc-1', toolName: 'read_file' });
    await eventStore.appendEvent('run-done', 'run_finished', { status: { state: 'done', result }, result });
    await runsStore.transitionRun('run-done', 'done', { result });

    const res = await app.handle(new Request('http://localhost/v1/runs/run-done/events?since=1'));
    expect(res.status).toBe(200);
    const text = await Promise.race([
      res.text(),
      Bun.sleep(3000).then(() => {
        throw new Error('SSE stream did not close after run_finished');
      }),
    ]);
    const events = parseSseData(text);
    expect(events.map((e) => e.seq)).toEqual([2, 3]);
    expect(events.map((e) => e.type)).toEqual(['tool_started', 'run_finished']);
  });

  test('replays the full log when since is omitted', async () => {
    const { app, runsStore, eventStore } = makeHarness();
    await runsStore.createRun({
      runId: 'run-done-2',
      sessionId: 'session-4',
      agentId: 'agent-1',
      source: 'api',
    });
    const result = {
      subtype: 'success' as const,
      isError: false,
      result: 'ok',
      stopReason: 'end_turn',
      numTurns: 1,
      usage: {},
    };
    await eventStore.appendEvent('run-done-2', 'run_started', { agentId: 'agent-1' });
    await eventStore.appendEvent('run-done-2', 'run_finished', { status: { state: 'done', result }, result });
    await runsStore.transitionRun('run-done-2', 'done', { result });

    const res = await app.handle(new Request('http://localhost/v1/runs/run-done-2/events'));
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(parseSseData(text).map((e) => e.seq)).toEqual([1, 2]);
  });
});
