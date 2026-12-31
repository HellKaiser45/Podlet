/// <reference types="bun" />
import { describe, test, expect, beforeEach, afterEach, afterAll, mock } from 'bun:test';

// The store pulls in share.api, which reads window.location.origin at module
// evaluation, and @solidjs/router, whose revalidate is the trigger we count.
(globalThis as unknown as { window: unknown }).window = {
  location: { origin: 'http://test.local' },
};

let revalidateCalls: string[] = [];
mock.module('@solidjs/router', () => ({
  revalidate: (key: string) => {
    revalidateCalls.push(key);
    return Promise.resolve();
  },
}));

const realSetTimeout = globalThis.setTimeout;
const encoder = new TextEncoder();

interface SseStream {
  send(frame: unknown): void;
  close(): void;
  response(): Response;
}

const openStreams: SseStream[] = [];

function controllableSse(): SseStream {
  let ctrl!: ReadableStreamDefaultController<Uint8Array>;
  let closed = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      ctrl = controller;
    },
  });
  const sse: SseStream = {
    send(frame) {
      if (!closed) ctrl.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
    },
    close() {
      if (closed) return;
      closed = true;
      try { ctrl.close(); } catch { /* already errored */ }
    },
    response() {
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    },
  };
  openStreams.push(sse);
  return sse;
}

interface FetchCall { url: string; method: string }

const realFetch = globalThis.fetch;

let fetchCalls: FetchCall[] = [];
let fetchHandler: (url: string, init: RequestInit) => Response | Promise<Response>;

globalThis.fetch = (async (input: unknown, init: RequestInit = {}) => {
  const url = typeof input === 'string'
    ? input
    : input instanceof URL
      ? input.toString()
      : (input as Request).url;
  const method = (init.method ?? 'GET').toUpperCase();
  fetchCalls.push({ url, method });
  return await fetchHandler(url, init);
}) as typeof fetch;

fetchHandler = (url) => {
  throw new Error(`Unexpected fetch: ${url}`);
};

const runsStore = await import('./runs.store');

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timed out');
    await new Promise<void>(resolve => realSetTimeout(resolve, 2));
  }
}

const tick = (ms = 20) => new Promise<void>(resolve => realSetTimeout(resolve, ms));

function startWithStream(): SseStream {
  const stream = controllableSse();
  fetchHandler = (url) => {
    if (url.endsWith('/api/runs/status')) return stream.response();
    throw new Error(`Unexpected fetch: ${url}`);
  };
  runsStore.startRunStatusSubscription();
  return stream;
}

beforeEach(() => {
  revalidateCalls = [];
  fetchCalls = [];
  openStreams.length = 0;
  runsStore.stopRunStatusSubscription();
  runsStore.setKnownRunIds([]);
});

afterEach(() => {
  runsStore.stopRunStatusSubscription();
  for (const stream of openStreams) stream.close();
});

afterAll(() => {
  globalThis.fetch = realFetch;
});

describe('runs.store run-status subscription', () => {
  test('a snapshot frame sets the live-status set', async () => {
    const s = startWithStream();
    s.send({
      type: 'snapshot',
      runs: [
        { runId: 'run-1', status: 'running', label: 'My chat' },
        { runId: 'run-2', status: 'awaiting_approval', label: null },
      ],
    });

    await waitFor(() => runsStore.liveRunStatus('run-1') === 'running');
    expect(runsStore.snapshotReady()).toBe(true);
    expect(runsStore.liveRunStatus('run-1')).toBe('running');
    expect(runsStore.liveRunStatus('run-2')).toBe('awaiting_approval');
    expect(runsStore.liveRunStatus('run-missing')).toBeNull();
  });

  test('a run_status frame patches a known row without /runids and preserves its label', async () => {
    runsStore.setKnownRunIds(['run-k1']);
    const s = startWithStream();
    s.send({ type: 'snapshot', runs: [{ runId: 'run-k1', status: 'running', label: 'My chat' }] });
    await waitFor(() => runsStore.liveRunStatus('run-k1') === 'running');

    s.send({ type: 'run_status', runId: 'run-k1', status: 'awaiting_approval', label: null });
    await waitFor(() => runsStore.liveRunStatus('run-k1') === 'awaiting_approval');

    expect(runsStore.liveRuns['run-k1']?.label).toBe('My chat');
    expect(revalidateCalls).toHaveLength(0);
  });

  test('a terminal run_status frame clears that run badge', async () => {
    runsStore.setKnownRunIds(['run-t1']);
    const s = startWithStream();
    s.send({ type: 'snapshot', runs: [{ runId: 'run-t1', status: 'running', label: 'X' }] });
    await waitFor(() => runsStore.liveRunStatus('run-t1') === 'running');

    s.send({ type: 'run_status', runId: 'run-t1', status: null, label: null });
    await waitFor(() => runsStore.liveRunStatus('run-t1') === null);

    expect(runsStore.liveRunStatus('run-t1')).toBeNull();
    expect(revalidateCalls).toHaveLength(0);
  });

  test('an unknown runId triggers exactly one /runids revalidation', async () => {
    runsStore.setKnownRunIds(['run-known']);
    const s = startWithStream();
    s.send({ type: 'snapshot', runs: [] });
    await waitFor(() => runsStore.snapshotReady());

    s.send({ type: 'run_status', runId: 'run-new', status: 'running', label: null });
    await waitFor(() => runsStore.liveRunStatus('run-new') === 'running');

    await tick(50);
    expect(revalidateCalls.filter(key => key === 'runIds')).toHaveLength(1);
    expect(runsStore.liveRunStatus('run-new')).toBe('running');
  });

  test('heartbeat frames are ignored', async () => {
    runsStore.setKnownRunIds(['run-h1']);
    const s = startWithStream();
    s.send({ type: 'snapshot', runs: [{ runId: 'run-h1', status: 'running', label: 'X' }] });
    await waitFor(() => runsStore.liveRunStatus('run-h1') === 'running');

    s.send({ type: 'heartbeat', timestamp: new Date().toISOString() });
    await tick(30);

    expect(runsStore.liveRunStatus('run-h1')).toBe('running');
    expect(revalidateCalls).toHaveLength(0);
  });

  test('no periodic timer remains: nothing fires on a 60s advance', async () => {
    const scheduledTimeoutDelays: number[] = [];
    let setIntervalCalls = 0;
    const savedSetTimeout = globalThis.setTimeout;
    const savedSetInterval = globalThis.setInterval;
    const savedClearTimeout = globalThis.clearTimeout;
    globalThis.setTimeout = ((_cb: (...args: any[]) => void, ms?: number) => {
      scheduledTimeoutDelays.push(ms ?? 0);
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }) as unknown as typeof setTimeout;
    globalThis.setInterval = ((..._args: any[]) => {
      setIntervalCalls++;
      return 0 as unknown as ReturnType<typeof setInterval>;
    }) as unknown as typeof setInterval;
    globalThis.clearTimeout = (() => {}) as unknown as typeof clearTimeout;

    try {
      runsStore.setKnownRunIds(['run-n1']);
      const s = startWithStream();
      s.send({ type: 'snapshot', runs: [{ runId: 'run-n1', status: 'running', label: 'X' }] });
      await waitFor(() => runsStore.liveRunStatus('run-n1') === 'running');

      // A healthy connection schedules nothing at all: heartbeats are pushed by
      // the gateway, so there is no client-side timer to fire.
      expect(setIntervalCalls).toBe(0);
      expect(scheduledTimeoutDelays).toHaveLength(0);

      // Advancing a simulated 60 seconds therefore has nothing to run.
      const dueWithin60s = scheduledTimeoutDelays.filter(delay => delay <= 60_000);
      expect(dueWithin60s).toHaveLength(0);

      const fetchesBefore = fetchCalls.length;
      await new Promise<void>(resolve => savedSetTimeout(resolve, 20));
      expect(fetchCalls.length).toBe(fetchesBefore);
      expect(revalidateCalls).toHaveLength(0);
    } finally {
      globalThis.setTimeout = savedSetTimeout;
      globalThis.setInterval = savedSetInterval;
      globalThis.clearTimeout = savedClearTimeout;
    }
  });
});
