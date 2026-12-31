/// <reference types="bun" />
import { describe, test, expect, beforeEach, afterEach, afterAll, mock } from 'bun:test';

// The store pulls in share.api, which reads window.location.origin at module
// evaluation, and @solidjs/router, which installs a long-lived interval. Set up
// a browser-ish global and stub the router before importing the store.
(globalThis as unknown as { window: unknown }).window = {
  location: { origin: 'http://test.local' },
};

mock.module('@solidjs/router', () => ({
  revalidate: () => Promise.resolve(),
}));

const realSetTimeout = globalThis.setTimeout;
const realConsoleError = console.error;
const realFetch = globalThis.fetch;
const encoder = new TextEncoder();

interface FetchCall {
  url: string;
  method: string;
  signal?: AbortSignal;
}

let fetchCalls: FetchCall[] = [];
let fetchHandler: (url: string, init: RequestInit) => Response | Promise<Response>;

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

globalThis.fetch = (async (input: unknown, init: RequestInit = {}) => {
  const url = typeof input === 'string'
    ? input
    : input instanceof URL
      ? input.toString()
      : (input as Request).url;
  const method = (init.method ?? 'GET').toUpperCase();
  fetchCalls.push({ url, method, signal: init.signal ?? undefined });
  return await fetchHandler(url, init);
}) as typeof fetch;

fetchHandler = (url) => {
  if (url.endsWith('/api/files/limits')) return jsonResponse({});
  throw new Error(`Unexpected fetch during setup: ${url}`);
};

const chatStore = await import('./chat.store');
const chatInput = await import('./chatInput.store');

function controllableSse() {
  let ctrl!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      ctrl = controller;
    },
  });
  return {
    send(event: unknown) {
      ctrl.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
    },
    fail(message = 'transport dropped') {
      ctrl.error(new Error(message));
    },
    close() {
      ctrl.close();
    },
    response() {
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    },
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timed out');
    await new Promise<void>(resolve => realSetTimeout(resolve, 2));
  }
}

const tick = (ms = 20) => new Promise<void>(resolve => realSetTimeout(resolve, ms));

function lastMessageContent(): string {
  const msgs = chatStore.state.messages;
  const last = msgs[msgs.length - 1];
  return typeof last?.content === 'string' ? last.content : '';
}

function replayCalls() {
  return fetchCalls.filter(
    call => call.method === 'GET' && call.url.endsWith('/api/chat/run-1/stream'),
  );
}

beforeEach(() => {
  fetchCalls = [];
  chatStore.clearConversation();
  chatStore.setRunId('run-1');
  chatInput.setSelectedAgent('agent-1');
  console.error = () => {};
  fetchHandler = (url) => {
    if (url.endsWith('/api/files/limits')) return jsonResponse({});
    return jsonResponse({ message: 'unexpected' }, 500);
  };
});

afterEach(() => {
  globalThis.setTimeout = realSetTimeout;
  console.error = () => {};
});

afterAll(() => {
  console.error = realConsoleError;
  globalThis.setTimeout = realSetTimeout;
  globalThis.fetch = realFetch;
});

describe('chat.store stream reconnect', () => {
  test('a mid-stream transport failure reconnects against the replay endpoint with backoff', async () => {
    const post = controllableSse();
    const replay = controllableSse();
    fetchHandler = (url, init) => {
      const method = (init.method ?? 'GET').toUpperCase();
      if (method === 'POST' && url.endsWith('/api/chat')) return post.response();
      if (method === 'GET' && url.endsWith('/api/chat/run-1/stream')) return replay.response();
      return jsonResponse({ message: 'unexpected' }, 500);
    };

    const recordedDelays: number[] = [];
    globalThis.setTimeout = ((cb: (...args: any[]) => void, ms?: number, ...args: any[]) => {
      recordedDelays.push(ms ?? 0);
      return realSetTimeout(cb, 0, ...args);
    }) as unknown as typeof setTimeout;

    chatStore.callstreamandhandleevents('hello');
    await waitFor(() => chatStore.state.messages.some(m => m.role === 'assistant'));
    post.send({ type: 'TEXT_MESSAGE_CHUNK', delta: 'partial', AgentId: 'agent-1' });
    await waitFor(() => lastMessageContent() === 'partial');

    post.fail();

    await waitFor(() => replayCalls().length === 1);
    expect(replayCalls()[0].url).toBe('http://test.local/api/chat/run-1/stream');
    expect(recordedDelays).toEqual([1000]);

    replay.send({
      type: 'CUSTOM',
      name: 'TURN_STARTED',
      AgentId: 'agent-1',
      data: { message: { role: 'user', content: 'hello' }, agentId: 'agent-1' },
    });
    replay.send({ type: 'TEXT_MESSAGE_CHUNK', delta: 'partial full', AgentId: 'agent-1' });
    replay.close();
    await waitFor(() => chatStore.state.status === 'idle');
    expect(chatStore.state.error).toBeUndefined();
  });

  test('retries are bounded and after exhaustion status is idle with connection-lost error', async () => {
    const post = controllableSse();
    fetchHandler = (url, init) => {
      const method = (init.method ?? 'GET').toUpperCase();
      if (method === 'POST' && url.endsWith('/api/chat')) return post.response();
      if (method === 'GET' && url.endsWith('/api/chat/run-1/stream')) {
        return jsonResponse({ message: 'gateway down' }, 503);
      }
      return jsonResponse({ message: 'unexpected' }, 500);
    };

    const recordedDelays: number[] = [];
    globalThis.setTimeout = ((cb: (...args: any[]) => void, ms?: number, ...args: any[]) => {
      recordedDelays.push(ms ?? 0);
      return realSetTimeout(cb, 0, ...args);
    }) as unknown as typeof setTimeout;

    chatStore.callstreamandhandleevents('hello');
    await waitFor(() => chatStore.state.messages.some(m => m.role === 'assistant'));
    post.fail();

    await waitFor(() => chatStore.state.error !== undefined, 4000);

    expect(chatStore.state.error).toContain('Connection to agent lost');
    expect(chatStore.state.status).toBe('idle');
    expect(replayCalls().length).toBe(5);
    expect(recordedDelays).toEqual([1000, 2000, 5000, 5000, 5000]);
  });

  test('a 404 from the replay endpoint loads persisted history and settles idle with no error', async () => {
    const post = controllableSse();
    const persisted = [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'finished while away' },
    ];
    fetchHandler = (url, init) => {
      const method = (init.method ?? 'GET').toUpperCase();
      if (method === 'POST' && url.endsWith('/api/chat')) return post.response();
      if (method === 'GET' && url.endsWith('/api/chat/run-1/stream')) {
        return jsonResponse({ message: 'No active stream' }, 404);
      }
      if (method === 'GET' && url.endsWith('/api/history/run-1')) return jsonResponse(persisted);
      return jsonResponse({ message: 'unexpected' }, 500);
    };

    globalThis.setTimeout = ((cb: (...args: any[]) => void, _ms?: number, ...args: any[]) =>
      realSetTimeout(cb, 0, ...args)) as unknown as typeof setTimeout;

    chatStore.callstreamandhandleevents('hello');
    await waitFor(() => chatStore.state.messages.some(m => m.role === 'assistant'));
    post.fail();

    await waitFor(
      () => chatStore.state.status === 'idle'
        && fetchCalls.some(c => c.method === 'GET' && c.url.endsWith('/api/history/run-1')),
    );
    await tick();

    expect(chatStore.state.error).toBeUndefined();
    expect(chatStore.state.status).toBe('idle');
    expect(chatStore.state.messages.length).toBe(2);
    expect(chatStore.state.messages[1].role).toBe('assistant');
    expect(chatStore.state.messages[1].content).toBe('finished while away');
    expect(replayCalls().length).toBe(1);
  });

  test('an intentional abort / conversation switch produces no retry', async () => {
    const post = controllableSse();
    fetchHandler = (url, init) => {
      const method = (init.method ?? 'GET').toUpperCase();
      if (method === 'POST' && url.endsWith('/api/chat')) return post.response();
      if (url.endsWith('/api/chat/run-1/stream')) return jsonResponse({}, 500);
      return jsonResponse({ message: 'unexpected' }, 500);
    };

    chatStore.callstreamandhandleevents('hello');
    await waitFor(() => chatStore.state.messages.some(m => m.role === 'assistant'));
    post.send({ type: 'TEXT_MESSAGE_CHUNK', delta: 'partial', AgentId: 'agent-1' });
    await waitFor(() => lastMessageContent() === 'partial');

    // clearConversation is the switch path: it invalidates the generation and
    // aborts the active stream.
    chatStore.clearConversation();
    post.fail();
    await tick(50);

    expect(replayCalls().length).toBe(0);
  });

  test('a reconnect scheduled before a conversation switch is a stale no-op', async () => {
    const post = controllableSse();
    const pending: Array<() => void> = [];
    fetchHandler = (url, init) => {
      const method = (init.method ?? 'GET').toUpperCase();
      if (method === 'POST' && url.endsWith('/api/chat')) return post.response();
      if (url.endsWith('/api/chat/run-1/stream')) return jsonResponse({}, 500);
      return jsonResponse({ message: 'unexpected' }, 500);
    };

    globalThis.setTimeout = ((cb: (...args: any[]) => void) => {
      pending.push(cb as () => void);
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }) as unknown as typeof setTimeout;

    chatStore.callstreamandhandleevents('hello');
    await waitFor(() => chatStore.state.messages.some(m => m.role === 'assistant'));
    post.fail();
    await waitFor(() => pending.length === 1);

    chatStore.clearConversation();
    pending[0]();
    await tick();

    expect(replayCalls().length).toBe(0);
  });

  test('reconnect replays the turn without duplicating user or assistant bubbles', async () => {
    const post = controllableSse();
    const replay = controllableSse();
    fetchHandler = (url, init) => {
      const method = (init.method ?? 'GET').toUpperCase();
      if (method === 'POST' && url.endsWith('/api/chat')) return post.response();
      if (method === 'GET' && url.endsWith('/api/chat/run-1/stream')) return replay.response();
      return jsonResponse({ message: 'unexpected' }, 500);
    };

    globalThis.setTimeout = ((cb: (...args: any[]) => void, _ms?: number, ...args: any[]) =>
      realSetTimeout(cb, 0, ...args)) as unknown as typeof setTimeout;

    chatStore.callstreamandhandleevents('hello');
    await waitFor(() => chatStore.state.messages.some(m => m.role === 'assistant'));
    post.send({ type: 'TEXT_MESSAGE_CHUNK', delta: 'Hello ', AgentId: 'agent-1' });
    await waitFor(() => lastMessageContent() === 'Hello ');
    post.fail();

    await waitFor(() => replayCalls().length === 1);
    replay.send({
      type: 'CUSTOM',
      name: 'TURN_STARTED',
      AgentId: 'agent-1',
      data: { message: { role: 'user', content: 'hello' }, agentId: 'agent-1' },
    });
    replay.send({ type: 'TEXT_MESSAGE_CHUNK', delta: 'Hello world', AgentId: 'agent-1' });
    replay.close();

    await waitFor(() => chatStore.state.status === 'idle');

    expect(chatStore.state.messages.map((m: any) => m.role)).toEqual(['user', 'assistant']);
    expect(chatStore.state.messages[1].content).toBe('Hello world');
    expect(chatStore.state.error).toBeUndefined();
  });
});

describe('chat.store stopStream', () => {
  const persistedPartial = [
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: 'partial turn' },
  ];

  test('stop on a forced cancel settles idle from history and never re-attaches', async () => {
    const post = controllableSse();
    fetchHandler = (url, init) => {
      const method = (init.method ?? 'GET').toUpperCase();
      if (method === 'POST' && url.endsWith('/api/chat')) return post.response();
      if (method === 'POST' && url.endsWith('/api/chat/run-1/cancel')) {
        return jsonResponse({ status: 'cancelled', forced: true });
      }
      if (method === 'GET' && url.endsWith('/api/history/run-1')) return jsonResponse(persistedPartial);
      if (method === 'GET' && url.endsWith('/api/chat/run-1/stream')) {
        return jsonResponse({ message: 'should not re-attach' }, 500);
      }
      return jsonResponse({ message: 'unexpected' }, 500);
    };

    chatStore.callstreamandhandleevents('hello');
    await waitFor(() => chatStore.state.messages.some(m => m.role === 'assistant'));
    post.send({ type: 'TEXT_MESSAGE_CHUNK', delta: 'partial', AgentId: 'agent-1' });
    await waitFor(() => lastMessageContent() === 'partial');

    await chatStore.stopStream();
    post.fail();
    await tick();

    expect(chatStore.state.status).toBe('idle');
    expect(chatStore.state.error).toBeUndefined();
    expect(chatStore.state.messages.length).toBe(2);
    expect(chatStore.state.messages[1].content).toBe('partial turn');
    expect(replayCalls().length).toBe(0);
  });

  test('stop on a normal terminal cancel does not re-attach either', async () => {
    const post = controllableSse();
    fetchHandler = (url, init) => {
      const method = (init.method ?? 'GET').toUpperCase();
      if (method === 'POST' && url.endsWith('/api/chat')) return post.response();
      if (method === 'POST' && url.endsWith('/api/chat/run-1/cancel')) {
        return jsonResponse({ status: 'finished', forced: false });
      }
      if (method === 'GET' && url.endsWith('/api/history/run-1')) return jsonResponse(persistedPartial);
      if (method === 'GET' && url.endsWith('/api/chat/run-1/stream')) {
        return jsonResponse({ message: 'should not re-attach' }, 500);
      }
      return jsonResponse({ message: 'unexpected' }, 500);
    };

    chatStore.callstreamandhandleevents('hello');
    await waitFor(() => chatStore.state.messages.some(m => m.role === 'assistant'));
    post.send({ type: 'TEXT_MESSAGE_CHUNK', delta: 'partial', AgentId: 'agent-1' });
    await waitFor(() => lastMessageContent() === 'partial');

    await chatStore.stopStream();
    post.fail();
    await tick();

    expect(chatStore.state.status).toBe('idle');
    expect(chatStore.state.error).toBeUndefined();
    expect(replayCalls().length).toBe(0);
  });

  test('stop cancels a pending reconnect so its timer becomes a no-op', async () => {
    const post = controllableSse();
    const pending: Array<() => void> = [];
    globalThis.setTimeout = ((cb: (...args: any[]) => void) => {
      pending.push(cb as () => void);
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }) as unknown as typeof setTimeout;

    fetchHandler = (url, init) => {
      const method = (init.method ?? 'GET').toUpperCase();
      if (method === 'POST' && url.endsWith('/api/chat')) return post.response();
      if (method === 'POST' && url.endsWith('/api/chat/run-1/cancel')) {
        return jsonResponse({ status: 'cancelled', forced: false });
      }
      if (method === 'GET' && url.endsWith('/api/history/run-1')) return jsonResponse(persistedPartial);
      if (method === 'GET' && url.endsWith('/api/chat/run-1/stream')) {
        return jsonResponse({ message: 'should not re-attach' }, 500);
      }
      return jsonResponse({ message: 'unexpected' }, 500);
    };

    chatStore.callstreamandhandleevents('hello');
    await waitFor(() => chatStore.state.messages.some(m => m.role === 'assistant'));
    post.send({ type: 'TEXT_MESSAGE_CHUNK', delta: 'partial', AgentId: 'agent-1' });
    await waitFor(() => lastMessageContent() === 'partial');
    post.fail();
    await waitFor(() => pending.length === 1);

    await chatStore.stopStream();
    expect(chatStore.state.status).toBe('idle');

    // Let the reconnect timer that was scheduled before the stop fire.
    pending[0]();
    await tick();

    expect(replayCalls().length).toBe(0);
  });

  test('a 404 cancel response settles idle with no error banner', async () => {
    const post = controllableSse();
    fetchHandler = (url, init) => {
      const method = (init.method ?? 'GET').toUpperCase();
      if (method === 'POST' && url.endsWith('/api/chat')) return post.response();
      if (method === 'POST' && url.endsWith('/api/chat/run-1/cancel')) {
        return jsonResponse({ message: 'No active run for runId: run-1' }, 404);
      }
      if (method === 'GET' && url.endsWith('/api/history/run-1')) return jsonResponse(persistedPartial);
      if (method === 'GET' && url.endsWith('/api/chat/run-1/stream')) {
        return jsonResponse({ message: 'should not re-attach' }, 500);
      }
      return jsonResponse({ message: 'unexpected' }, 500);
    };

    chatStore.callstreamandhandleevents('hello');
    await waitFor(() => chatStore.state.messages.some(m => m.role === 'assistant'));
    post.send({ type: 'TEXT_MESSAGE_CHUNK', delta: 'partial', AgentId: 'agent-1' });
    await waitFor(() => lastMessageContent() === 'partial');

    await chatStore.stopStream();
    post.fail();
    await tick();

    expect(chatStore.state.status).toBe('idle');
    expect(chatStore.state.error).toBeUndefined();
    expect(chatStore.state.messages.length).toBe(2);
    expect(replayCalls().length).toBe(0);
  });

  test('a transport failure on the cancel request settles idle with an honest error', async () => {
    const post = controllableSse();
    fetchHandler = (url, init) => {
      const method = (init.method ?? 'GET').toUpperCase();
      if (method === 'POST' && url.endsWith('/api/chat')) return post.response();
      if (method === 'POST' && url.endsWith('/api/chat/run-1/cancel')) {
        return Promise.reject(new Error('network down'));
      }
      return jsonResponse({ message: 'unexpected' }, 500);
    };

    chatStore.callstreamandhandleevents('hello');
    await waitFor(() => chatStore.state.messages.some(m => m.role === 'assistant'));
    post.send({ type: 'TEXT_MESSAGE_CHUNK', delta: 'partial', AgentId: 'agent-1' });
    await waitFor(() => lastMessageContent() === 'partial');

    await chatStore.stopStream();
    post.fail();
    await tick();

    expect(chatStore.state.status).toBe('idle');
    expect(chatStore.state.error).toContain('Could not reach the server');
    expect(replayCalls().length).toBe(0);
  });

  test('stop keeps the run status until the cancel outcome is known', async () => {
    const post = controllableSse();
    let resolveCancel!: (response: Response) => void;
    const cancelResponse = new Promise<Response>(resolve => { resolveCancel = resolve; });
    fetchHandler = (url, init) => {
      const method = (init.method ?? 'GET').toUpperCase();
      if (method === 'POST' && url.endsWith('/api/chat')) return post.response();
      if (method === 'POST' && url.endsWith('/api/chat/run-1/cancel')) return cancelResponse;
      if (method === 'GET' && url.endsWith('/api/history/run-1')) return jsonResponse(persistedPartial);
      return jsonResponse({ message: 'unexpected' }, 500);
    };

    chatStore.callstreamandhandleevents('hello');
    await waitFor(() => chatStore.state.messages.some(m => m.role === 'assistant'));
    post.send({ type: 'TEXT_MESSAGE_CHUNK', delta: 'partial', AgentId: 'agent-1' });
    await waitFor(() => lastMessageContent() === 'partial');

    const stopping = chatStore.stopStream();
    await waitFor(() => fetchCalls.some(
      call => call.method === 'POST' && call.url.endsWith('/api/chat/run-1/cancel'),
    ));
    expect(chatStore.state.status).toBe('running');

    resolveCancel(jsonResponse({ status: 'cancelled', forced: false }));
    await stopping;
    post.fail();
    await tick();

    expect(chatStore.state.status).toBe('idle');
  });

  test('loadConversation() with no options still attaches to the run', async () => {
    const replay = controllableSse();
    const persisted = [{ role: 'user', content: 'hello' }];
    fetchHandler = (url, init) => {
      const method = (init.method ?? 'GET').toUpperCase();
      if (method === 'GET' && url.endsWith('/api/history/run-1')) return jsonResponse(persisted);
      if (method === 'GET' && url.endsWith('/api/chat/run-1/stream')) return replay.response();
      return jsonResponse({ message: 'unexpected' }, 500);
    };

    const loading = chatStore.loadConversation();
    await waitFor(() => replayCalls().length === 1);
    expect(replayCalls()[0].url).toBe('http://test.local/api/chat/run-1/stream');
    replay.close();
    await loading;
    await waitFor(() => chatStore.state.status === 'idle');
  });
});
