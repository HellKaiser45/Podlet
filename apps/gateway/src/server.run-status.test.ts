import { describe, test, expect, afterAll } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { chatRoutes } from './server';
import { AgentEventStream } from './stream_handler';
import AppContainer, { RunStatusBus, type RunStatusEvent } from './runtime';

const tmpRoot = await mkdtemp(join(import.meta.dir, '.run-status-test-'));

afterAll(async () => {
  await rm(tmpRoot, { recursive: true, force: true });
});

interface HistoryRow {
  runId: string;
  preview: string | null;
  label: string | null;
  createdAt: Date | null;
}

function makeHarness() {
  const bus = new RunStatusBus();
  const history = { rows: [] as HistoryRow[] };
  const container = {
    initConfig: { podletDir: tmpRoot },
    eventManager: {} as Record<string, AgentEventStream>,
    runStatusBus: bus,
    historyManager: {
      getAllRuns: async () => history.rows,
    },
    orchestrator: {
      executeAgent: async () => ({ status: 'finished' }),
    },
  } as unknown as AppContainer;
  const app = chatRoutes(container);
  return { container, bus, history, app };
}

class SseReader {
  private reader: any;
  private decoder = new TextDecoder();
  private buffer = '';
  private frames: any[] = [];
  private done = false;

  constructor(res: Response) {
    this.reader = res.body!.getReader();
    void this.pump();
  }

  private async pump() {
    try {
      while (true) {
        const { done, value } = await this.reader.read();
        if (done) {
          this.done = true;
          return;
        }
        // app.handle() hands back the decoded string chunks Elysia enqueued;
        // a real socket would give bytes, so handle both.
        this.buffer +=
          typeof value === 'string' ? value : this.decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = this.buffer.indexOf('\n\n')) !== -1) {
          const raw = this.buffer.slice(0, idx);
          this.buffer = this.buffer.slice(idx + 2);
          const dataLines = raw.split('\n').filter((line) => line.startsWith('data:'));
          if (dataLines.length === 0) continue;
          const data = dataLines.map((line) => line.slice(5).trimStart()).join('\n');
          this.frames.push(JSON.parse(data));
        }
      }
    } catch {
      this.done = true;
    }
  }

  async next(timeoutMs = 2000): Promise<any> {
    const deadline = Date.now() + timeoutMs;
    while (this.frames.length === 0) {
      if (this.done) throw new Error('SSE stream ended before a frame arrived');
      if (Date.now() > deadline) throw new Error('Timed out waiting for an SSE frame');
      await Bun.sleep(5);
    }
    return this.frames.shift();
  }

  /** Skip transport-only heartbeat frames. */
  async nextEvent(timeoutMs = 2000): Promise<any> {
    while (true) {
      const frame = await this.next(timeoutMs);
      if (frame?.type === 'heartbeat') continue;
      return frame;
    }
  }

  takeNow(): any[] {
    return this.frames.splice(0);
  }

  async expectNoneWithin(ms = 100): Promise<boolean> {
    await Bun.sleep(ms);
    return this.frames.length === 0;
  }

  async close() {
    this.done = true;
    try {
      await this.reader.cancel();
    } catch {
      // already closed
    }
  }
}

async function connectStatus(app: ReturnType<typeof chatRoutes>) {
  const ac = new AbortController();
  const res = await app.handle(
    new Request('http://localhost/runs/status', { signal: ac.signal }),
  );
  const reader = new SseReader(res);
  const snapshot = await reader.next();
  return { ac, res, reader, snapshot };
}

async function waitFor(predicate: () => boolean, timeoutMs = 500) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Condition not met in time');
    await Bun.sleep(5);
  }
}

async function disconnect(
  conn: Awaited<ReturnType<typeof connectStatus>>,
  bus: RunStatusBus,
) {
  conn.ac.abort();
  await conn.reader.close();
  await waitFor(() => bus.size === 0);
}

const chatBody = (runId: string) =>
  JSON.stringify({
    threadId: `thread-${runId}`,
    runId,
    agentId: 'agent-1',
    message: { role: 'user', content: 'hello' },
  });

const postChat = (app: ReturnType<typeof chatRoutes>, runId: string) =>
  app.handle(
    new Request('http://localhost/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: chatBody(runId),
    }),
  );

describe('GET /runs/status', () => {
  test('sends a live-run snapshot on connect and removes the subscriber on disconnect', async () => {
    const { container, bus, history, app } = makeHarness();

    const running = new AgentEventStream(join(tmpRoot, 'snap-running.log'));
    const suspended = new AgentEventStream(join(tmpRoot, 'snap-suspended.log'));
    suspended.setStatus('suspended');
    const terminal = new AgentEventStream(join(tmpRoot, 'snap-terminal.log'));
    await terminal.finish('finished');

    container.eventManager['run-a'] = running;
    container.eventManager['run-b'] = suspended;
    container.eventManager['run-c'] = terminal;

    history.rows = [
      { runId: 'run-a', preview: 'A preview', label: 'Alpha', createdAt: new Date() },
      { runId: 'run-b', preview: 'B preview', label: null, createdAt: new Date() },
    ];

    expect(bus.size).toBe(0);
    const conn = await connectStatus(app);
    expect(bus.size).toBe(1);

    expect(conn.snapshot).toEqual({
      type: 'snapshot',
      runs: [
        { runId: 'run-a', status: 'running', label: 'Alpha' },
        { runId: 'run-b', status: 'awaiting_approval', label: null },
      ],
    });

    bus.emit({ runId: 'run-a', status: 'running', label: null });
    const transition = await conn.reader.next();
    expect(transition).toEqual({
      type: 'run_status',
      runId: 'run-a',
      status: 'running',
      label: null,
    });

    await disconnect(conn, bus);
    expect(bus.size).toBe(0);
  });

  test('emits exactly one running event on create and one terminal event on finish', async () => {
    const { container, bus, app } = makeHarness();

    let resolveRun!: (value: { status: string }) => void;
    container.orchestrator = {
      executeAgent: () =>
        new Promise<{ status: string }>((resolve) => {
          resolveRun = resolve;
        }),
    } as unknown as AppContainer['orchestrator'];

    const conn = await connectStatus(app);
    expect(conn.snapshot).toEqual({ type: 'snapshot', runs: [] });

    const chatRes = await postChat(app, 'run-create');
    await chatRes.body?.cancel().catch(() => {});

    expect(await conn.reader.next()).toEqual({
      type: 'run_status',
      runId: 'run-create',
      status: 'running',
      label: null,
    });

    resolveRun({ status: 'finished' });

    expect(await conn.reader.next()).toEqual({
      type: 'run_status',
      runId: 'run-create',
      status: null,
      label: null,
    });
    expect(await conn.reader.expectNoneWithin(100)).toBe(true);

    await disconnect(conn, bus);
  });

  test('emits one awaiting_approval event on suspend and one terminal event on cancel', async () => {
    const { container, bus, app } = makeHarness();

    let resolveRun!: (value: { status: string }) => void;
    container.orchestrator = {
      executeAgent: () =>
        new Promise<{ status: string }>((resolve) => {
          resolveRun = resolve;
        }),
    } as unknown as AppContainer['orchestrator'];

    const conn = await connectStatus(app);

    const chatRes = await postChat(app, 'run-suspend');
    await chatRes.body?.cancel().catch(() => {});
    expect(await conn.reader.next()).toEqual({
      type: 'run_status',
      runId: 'run-suspend',
      status: 'running',
      label: null,
    });

    resolveRun({ status: 'suspended' });
    expect(await conn.reader.next()).toEqual({
      type: 'run_status',
      runId: 'run-suspend',
      status: 'awaiting_approval',
      label: null,
    });

    const cancelRes = await app.handle(
      new Request('http://localhost/chat/run-suspend/cancel', { method: 'POST' }),
    );
    expect(await cancelRes.json()).toEqual({ status: 'cancelled', forced: false });

    expect(await conn.reader.next()).toEqual({
      type: 'run_status',
      runId: 'run-suspend',
      status: null,
      label: null,
    });
    expect(await conn.reader.expectNoneWithin(100)).toBe(true);

    await disconnect(conn, bus);
  });

  test('emits exactly one terminal event for a forced cancel', async () => {
    const { container, bus, app } = makeHarness();

    const session = new AgentEventStream(join(tmpRoot, 'forced-bus.log'));
    container.eventManager['run-forced'] = session;

    const conn = await connectStatus(app);
    expect(conn.snapshot).toEqual({
      type: 'snapshot',
      runs: [{ runId: 'run-forced', status: 'running', label: null }],
    });

    const res = await app.handle(
      new Request('http://localhost/chat/run-forced/cancel', { method: 'POST' }),
    );
    expect(await res.json()).toEqual({ status: 'cancelled', forced: true });

    expect(await conn.reader.nextEvent()).toEqual({
      type: 'run_status',
      runId: 'run-forced',
      status: null,
      label: null,
    });
    expect(await conn.reader.expectNoneWithin(100)).toBe(true);

    await disconnect(conn, bus);
  }, 20_000);

  test('emits exactly one terminal event when the reaper ends an idle run', async () => {
    const bus = new RunStatusBus();
    const container = {
      initConfig: { podletDir: tmpRoot },
      eventManager: {} as Record<string, AgentEventStream>,
      runStatusBus: bus,
      historyManager: { getAllRuns: async () => [] },
    } as unknown as AppContainer;

    // Capture the reaper callback instead of waiting five minutes for it.
    let reaper: (() => void) | undefined;
    const originalSetInterval = globalThis.setInterval;
    globalThis.setInterval = ((callback: () => void) => {
      reaper = callback;
      return { unref() {} } as unknown as ReturnType<typeof setInterval>;
    }) as typeof setInterval;

    let app: ReturnType<typeof chatRoutes>;
    try {
      app = chatRoutes(container);
    } finally {
      globalThis.setInterval = originalSetInterval;
    }
    expect(reaper).toBeDefined();

    const session = new AgentEventStream(join(tmpRoot, 'reaped.log'));
    Object.defineProperty(session, 'idleMs', {
      get: () => 31 * 60 * 1000,
      configurable: true,
    });
    container.eventManager['run-reap'] = session;

    const conn = await connectStatus(app!);
    expect(conn.snapshot).toEqual({
      type: 'snapshot',
      runs: [{ runId: 'run-reap', status: 'running', label: null }],
    });

    reaper!();

    expect(session.status).toBe('error');
    expect(container.eventManager['run-reap']).toBeUndefined();

    expect(await conn.reader.next()).toEqual({
      type: 'run_status',
      runId: 'run-reap',
      status: null,
      label: null,
    });
    expect(await conn.reader.expectNoneWithin(100)).toBe(true);

    await disconnect(conn, bus);
  });

  test('leaves a suspended run untouched no matter how long it waits for approval', async () => {
    const bus = new RunStatusBus();
    const container = {
      initConfig: { podletDir: tmpRoot },
      eventManager: {} as Record<string, AgentEventStream>,
      runStatusBus: bus,
      historyManager: { getAllRuns: async () => [] },
    } as unknown as AppContainer;

    // Capture the reaper callback instead of waiting five minutes for it.
    let reaper: (() => void) | undefined;
    const originalSetInterval = globalThis.setInterval;
    globalThis.setInterval = ((callback: () => void) => {
      reaper = callback;
      return { unref() {} } as unknown as ReturnType<typeof setInterval>;
    }) as typeof setInterval;

    let app: ReturnType<typeof chatRoutes>;
    try {
      app = chatRoutes(container);
    } finally {
      globalThis.setInterval = originalSetInterval;
    }
    expect(reaper).toBeDefined();

    const session = new AgentEventStream(join(tmpRoot, 'suspended-reap.log'));
    session.setStatus('suspended');
    Object.defineProperty(session, 'idleMs', {
      get: () => 10 * 60 * 60 * 1000,
      configurable: true,
    });
    container.eventManager['run-approval'] = session;

    const conn = await connectStatus(app!);
    expect(conn.snapshot).toEqual({
      type: 'snapshot',
      runs: [{ runId: 'run-approval', status: 'awaiting_approval', label: null }],
    });

    reaper!();

    expect(session.status).toBe('suspended');
    expect(container.eventManager['run-approval']).toBe(session);
    expect(await conn.reader.expectNoneWithin(100)).toBe(true);

    await disconnect(conn, bus);
  });
});

describe('GET /runids', () => {
  test('still returns the run list with live statuses', async () => {
    const { container, history, app } = makeHarness();

    const running = new AgentEventStream(join(tmpRoot, 'runids-running.log'));
    const suspended = new AgentEventStream(join(tmpRoot, 'runids-suspended.log'));
    suspended.setStatus('suspended');
    container.eventManager['run-live'] = running;
    container.eventManager['run-paused'] = suspended;

    history.rows = [
      { runId: 'run-live', preview: 'p', label: 'Live', createdAt: null },
      { runId: 'run-paused', preview: 'q', label: null, createdAt: null },
      { runId: 'run-idle', preview: 'r', label: 'Idle', createdAt: null },
    ];

    const res = await app.handle(new Request('http://localhost/runids'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([
      { runId: 'run-live', preview: 'p', label: 'Live', createdAt: null, status: 'running' },
      { runId: 'run-paused', preview: 'q', label: null, createdAt: null, status: 'awaiting_approval' },
      { runId: 'run-idle', preview: 'r', label: 'Idle', createdAt: null, status: null },
    ]);
  });
});
