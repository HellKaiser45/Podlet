import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VirtualFileSystem } from '../src/system/sandbox';
import {
  MAX_HISTORY_IMAGES,
  buildGenerationPrompt,
  collectHistoryImages,
  runGeneration,
} from '../src/agent-loop/generation-runner';
import { hydrateArtifactHistory } from '../src/system/artifact-hydrate';
import { AgentToolManager } from '../src/tools/agents-as-tools';
import {
  Agent,
  AgentState,
  AgentStackFrame,
  ExecutionContext,
  GeneratedArtifact,
  ModelConfig,
  RunAgentInput,
  createContext,
} from '../src/types';

const RUN_ID = 'run-generation-test';

class FakeStream {
  events: any[] = [];
  closed = false;

  push(event: any): void {
    this.events.push(event);
  }

  isClosed(): boolean {
    return this.closed;
  }

  names(): string[] {
    return this.events.map((event) => event.name ?? event.type);
  }
}

interface FetchOptions {
  frames: string[];
  /** Raw body lines emitted before the frames (`: keep-alive`). */
  keepAlive?: string[];
  writeBytes?: Uint8Array;
  status?: number;
  body?: string;
}

function makeFetch(options: FetchOptions) {
  const requests: Array<{ url: string; body: any }> = [];

  const fetchImpl = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    requests.push({ url, body });

    if (options.status && options.status >= 400) {
      return new Response(options.body ?? '', { status: options.status });
    }

    if (options.writeBytes) {
      await Bun.write(body.out_path, options.writeBytes);
    }

    const lines: string[] = [];
    for (const keepAlive of options.keepAlive ?? []) lines.push(`${keepAlive}\n\n`);
    for (const frame of options.frames) lines.push(`data: ${frame}\n\n`);
    lines.push('data: [DONE]\n\n');

    return new Response(lines.join(''), {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    });
  }) as unknown as typeof fetch;

  return { fetchImpl, requests };
}

const IMAGE_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);

const IMAGE_MODEL: ModelConfig = { provider: 'acme', model: 'image-1', kind: 'image' };

const AGENT: Agent = {
  agentId: 'imager',
  agentDescription: 'renders images',
  model: 'imager-model',
  system_prompt: 'You are an image maker.',
};

describe('runGeneration', () => {
  let dir: string;
  let vfs: VirtualFileSystem;
  let stream: FakeStream;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'podlet-generation-'));
    vfs = new VirtualFileSystem(dir, RUN_ID);
    await vfs.ensureRunRoot();
    stream = new FakeStream();
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function makeHarness(options: {
    history?: any[];
    input?: Partial<RunAgentInput>;
    models?: Record<string, ModelConfig>;
    agent?: Agent;
  } = {}) {
    const frame: AgentStackFrame = {
      frame_id: 'frame-1',
      agent_id: 'imager',
      history: options.history ?? [{ role: 'user', content: 'a cat' } as any],
      pending_approvals: [],
      status: 'running',
    };

    const input: RunAgentInput = {
      threadId: 'thread-1',
      runId: RUN_ID,
      message: { role: 'user', content: 'a cat' },
      agentId: 'imager',
      ...options.input,
    };

    const context: ExecutionContext = createContext(input, frame);

    const container = {
      modelManager: { load: (name: string) => (options.models ?? { 'imager-model': IMAGE_MODEL })[name] },
      initConfig: { podletDir: dir, llmApiUrl: 'http://python.test' },
      eventManager: { [RUN_ID]: stream } as any,
    };

    return { context, container, agentDef: options.agent ?? AGENT };
  }

  test('image flow: stage + done frames write the file and complete the turn', async () => {
    const { context, container, agentDef } = makeHarness();
    const { fetchImpl, requests } = makeFetch({
      writeBytes: IMAGE_BYTES,
      frames: [
        JSON.stringify({
          type: 'stage', stage: 'submitted', elapsed_s: 0, job_id: null, provider_status: null, pct: null,
        }),
        JSON.stringify({
          type: 'done', path: 'ignored', mime: 'image/png', bytes: IMAGE_BYTES.byteLength,
        }),
      ],
    });

    await runGeneration({
      container,
      agentDef,
      context,
      vfs,
      emit: (event) => stream.push(event),
      transition: (state) => { context.currentState = state; },
      fetchImpl,
    });

    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe('http://python.test/generate/stream');

    const artifact = (context.frame.history.at(-1) as any).artifacts[0] as GeneratedArtifact;
    expect(artifact.status).toBe('done');
    expect(artifact.kind).toBe('image');
    expect(artifact.mime).toBe('image/png');
    expect(artifact.bytes).toBe(IMAGE_BYTES.byteLength);
    expect(artifact.path.startsWith('artifacts/generated/')).toBe(true);

    expect(await Bun.file(vfs.resolveVirtual(artifact.path)).exists()).toBe(true);

    const names = stream.names();
    expect(names).toContain('GENERATION_STARTED');
    expect(names).toContain('GENERATION_PROGRESS');
    expect(names).toContain('GENERATION_FINISHED');
    expect(names).toContain('TEXT_MESSAGE_CHUNK');
    expect(names.indexOf('GENERATION_STARTED')).toBeLessThan(names.indexOf('GENERATION_PROGRESS'));
    expect(names.indexOf('GENERATION_PROGRESS')).toBeLessThan(names.indexOf('GENERATION_FINISHED'));

    expect(context.currentState).toBe(AgentState.COMPLETED);
    expect(artifact.stage).toBe('submitted');
  });

  test('error frame emits GENERATION_FAILED and RUN_ERROR and fails the turn', async () => {
    const { context, container, agentDef } = makeHarness();
    const { fetchImpl } = makeFetch({
      frames: [JSON.stringify({ type: 'error', message: 'provider exploded', error_type: 'RuntimeError' })],
    });

    await runGeneration({
      container,
      agentDef,
      context,
      vfs,
      emit: (event) => stream.push(event),
      transition: (state) => { context.currentState = state; },
      fetchImpl,
    });

    const names = stream.names();
    expect(names).toContain('GENERATION_FAILED');
    expect(names).toContain('RUN_ERROR');

    const failed = stream.events.find((event) => event.name === 'GENERATION_FAILED');
    expect(failed.data.artifact.status).toBe('error');
    expect(failed.data.artifact.error).toBe('provider exploded');

    const runError = stream.events.find((event) => event.type === 'RUN_ERROR');
    expect(runError.message).toBe('provider exploded');

    expect(context.currentState).toBe(AgentState.FAILED);
    expect(context.error).toBe('provider exploded');
  });

  test('a done frame with image/jpeg renames the .png file to .jpg', async () => {
    const { context, container, agentDef } = makeHarness();
    const { fetchImpl } = makeFetch({
      writeBytes: IMAGE_BYTES,
      frames: [JSON.stringify({ type: 'done', path: 'ignored', mime: 'image/jpeg', bytes: 4 })],
    });

    await runGeneration({
      container,
      agentDef,
      context,
      vfs,
      emit: (event) => stream.push(event),
      transition: (state) => { context.currentState = state; },
      fetchImpl,
    });

    const artifact = (context.frame.history.at(-1) as any).artifacts[0] as GeneratedArtifact;
    expect(artifact.path.endsWith('.jpg')).toBe(true);
    expect(await Bun.file(vfs.resolveVirtual(artifact.path)).exists()).toBe(true);

    const pngPath = artifact.path.replace(/\.jpg$/, '.png');
    expect(await Bun.file(vfs.resolveVirtual(pngPath)).exists()).toBe(false);
  });

  test('prompt is the system prompt plus the user text without [ATTACHED] notices', async () => {
    const { context, container, agentDef } = makeHarness({
      history: [
        {
          role: 'user',
          content: [
            { type: 'text', text: '[ATTACHED] cat.png — artifacts/cat.png (image/png) — ok' },
            { type: 'text', text: 'draw a cat' },
          ],
        } as any,
      ],
    });
    const { fetchImpl, requests } = makeFetch({
      writeBytes: IMAGE_BYTES,
      frames: [JSON.stringify({ type: 'done', path: 'ignored', mime: 'image/png', bytes: 4 })],
    });

    await runGeneration({
      container,
      agentDef,
      context,
      vfs,
      emit: (event) => stream.push(event),
      transition: (state) => { context.currentState = state; },
      fetchImpl,
    });

    expect(requests[0]!.body.prompt).toBe('You are an image maker.\n\ndraw a cat');
  });

  test('an image attachment becomes an absolute reference; a non-image one does not', async () => {
    await Bun.write(vfs.resolveVirtual('artifacts/cat.png'), IMAGE_BYTES);
    await Bun.write(vfs.resolveVirtual('artifacts/notes.txt'), 'hello');

    const { context, container, agentDef } = makeHarness({
      input: { attachmentIds: ['artifacts/cat.png', 'artifacts/notes.txt'] },
    });
    const { fetchImpl, requests } = makeFetch({
      writeBytes: IMAGE_BYTES,
      frames: [JSON.stringify({ type: 'done', path: 'ignored', mime: 'image/png', bytes: 4 })],
    });

    await runGeneration({
      container,
      agentDef,
      context,
      vfs,
      emit: (event) => stream.push(event),
      transition: (state) => { context.currentState = state; },
      fetchImpl,
    });

    expect(requests[0]!.body.references).toEqual([vfs.resolveVirtual('artifacts/cat.png')]);
  });

  test(': keep-alive comment frames are ignored', async () => {
    const { context, container, agentDef } = makeHarness();
    const { fetchImpl } = makeFetch({
      writeBytes: IMAGE_BYTES,
      keepAlive: [': keep-alive'],
      frames: [JSON.stringify({ type: 'done', path: 'ignored', mime: 'image/png', bytes: 4 })],
    });

    await runGeneration({
      container,
      agentDef,
      context,
      vfs,
      emit: (event) => stream.push(event),
      transition: (state) => { context.currentState = state; },
      fetchImpl,
    });

    expect(context.currentState).toBe(AgentState.COMPLETED);
    expect(stream.names()).not.toContain('GENERATION_PROGRESS');
  });

  test('an image path named in the task text becomes a reference', async () => {
    await Bun.write(vfs.resolveVirtual('artifacts/generated/image-1.png'), IMAGE_BYTES);

    const { context, container, agentDef } = makeHarness({
      history: [{ role: 'user', content: 'animate artifacts/generated/image-1.png into a loop' } as any],
    });
    const { fetchImpl, requests } = makeFetch({
      writeBytes: IMAGE_BYTES,
      frames: [JSON.stringify({ type: 'done', path: 'ignored', mime: 'image/png', bytes: 4 })],
    });

    await runGeneration({
      container,
      agentDef,
      context,
      vfs,
      emit: (event) => stream.push(event),
      transition: (state) => { context.currentState = state; },
      fetchImpl,
    });

    expect(requests[0]!.body.references).toEqual([vfs.resolveVirtual('artifacts/generated/image-1.png')]);
    // The path token is not stripped from the prompt.
    expect(requests[0]!.body.prompt).toContain('artifacts/generated/image-1.png');
  });

  test('a path in the task text that does not exist is skipped', async () => {
    const { context, container, agentDef } = makeHarness({
      history: [{ role: 'user', content: 'animate artifacts/generated/missing.png' } as any],
    });
    const { fetchImpl, requests } = makeFetch({
      writeBytes: IMAGE_BYTES,
      frames: [JSON.stringify({ type: 'done', path: 'ignored', mime: 'image/png', bytes: 4 })],
    });

    await runGeneration({
      container,
      agentDef,
      context,
      vfs,
      emit: (event) => stream.push(event),
      transition: (state) => { context.currentState = state; },
      fetchImpl,
    });

    expect(requests[0]!.body.references).toEqual([]);
  });

  test('explicit references come first, then task-text paths, then attachments', async () => {
    await Bun.write(vfs.resolveVirtual('artifacts/a.png'), IMAGE_BYTES);
    await Bun.write(vfs.resolveVirtual('workspace/b.png'), IMAGE_BYTES);

    const { context, container, agentDef } = makeHarness({
      history: [{ role: 'user', content: 'use artifacts/a.png' } as any],
      input: { references: ['workspace/b.png'], attachmentIds: ['artifacts/a.png'] },
    });
    const { fetchImpl, requests } = makeFetch({
      writeBytes: IMAGE_BYTES,
      frames: [JSON.stringify({ type: 'done', path: 'ignored', mime: 'image/png', bytes: 4 })],
    });

    await runGeneration({
      container,
      agentDef,
      context,
      vfs,
      emit: (event) => stream.push(event),
      transition: (state) => { context.currentState = state; },
      fetchImpl,
    });

    expect(requests[0]!.body.references).toEqual([
      vfs.resolveVirtual('workspace/b.png'),
      vfs.resolveVirtual('artifacts/a.png'),
    ]);
  });

  test('a legacy string seconds "5" is sent as the number 5', async () => {
    const agent: Agent = { ...AGENT, generation: { seconds: '5' as unknown as number } };
    // `seconds` is a video option, so the legacy string is checked on a video model.
    const { context, container, agentDef } = makeHarness({
      agent,
      models: { 'imager-model': { provider: 'acme', model: 'video-1', kind: 'video' } },
    });
    const { fetchImpl, requests } = makeFetch({
      writeBytes: IMAGE_BYTES,
      frames: [JSON.stringify({ type: 'done', path: 'ignored', mime: 'image/png', bytes: 4 })],
    });

    await runGeneration({
      container,
      agentDef,
      context,
      vfs,
      emit: (event) => stream.push(event),
      transition: (state) => { context.currentState = state; },
      fetchImpl,
    });

    expect(requests[0]!.body.seconds).toBe(5);
  });

  test('a fractional seconds value is not sent', async () => {
    const agent: Agent = { ...AGENT, generation: { seconds: 5.5 } };
    const { context, container, agentDef } = makeHarness({ agent });
    const { fetchImpl, requests } = makeFetch({
      writeBytes: IMAGE_BYTES,
      frames: [JSON.stringify({ type: 'done', path: 'ignored', mime: 'image/png', bytes: 4 })],
    });

    await runGeneration({
      container,
      agentDef,
      context,
      vfs,
      emit: (event) => stream.push(event),
      transition: (state) => { context.currentState = state; },
      fetchImpl,
    });

    expect('seconds' in requests[0]!.body).toBe(false);
  });

  test('count is sent for an image and never for a video', async () => {
    const imageAgent: Agent = { ...AGENT, generation: { count: 3 } };
    const image = makeHarness({ agent: imageAgent });
    const imageFetch = makeFetch({
      writeBytes: IMAGE_BYTES,
      frames: [JSON.stringify({ type: 'done', path: 'ignored', mime: 'image/png', bytes: 4 })],
    });

    await runGeneration({
      container: image.container,
      agentDef: image.agentDef,
      context: image.context,
      vfs,
      emit: (event) => stream.push(event),
      transition: (state) => { image.context.currentState = state; },
      fetchImpl: imageFetch.fetchImpl,
    });

    expect(imageFetch.requests[0]!.body.count).toBe(3);

    const videoAgent: Agent = { ...AGENT, agentId: 'filmer', model: 'filmer-model', generation: { count: 3 } };
    const video = makeHarness({
      agent: videoAgent,
      models: { 'filmer-model': { provider: 'acme', model: 'video-1', kind: 'video' } },
    });
    const videoFetch = makeFetch({
      writeBytes: IMAGE_BYTES,
      frames: [JSON.stringify({ type: 'done', path: 'ignored', mime: 'video/mp4', bytes: 4 })],
    });

    await runGeneration({
      container: video.container,
      agentDef: video.agentDef,
      context: video.context,
      vfs,
      emit: (event) => stream.push(event),
      transition: (state) => { video.context.currentState = state; },
      fetchImpl: videoFetch.fetchImpl,
    });

    expect('count' in videoFetch.requests[0]!.body).toBe(false);
  });

  test('a per-request seconds beats the agent default', async () => {
    const agent: Agent = { ...AGENT, generation: { seconds: 5 } };
    const { context, container, agentDef } = makeHarness({
      agent,
      models: { 'imager-model': { provider: 'acme', model: 'video-1', kind: 'video' } },
      input: { generation: { seconds: 8 } },
    });
    const { fetchImpl, requests } = makeFetch({
      writeBytes: IMAGE_BYTES,
      frames: [JSON.stringify({ type: 'done', path: 'ignored', mime: 'video/mp4', bytes: 4 })],
    });

    await runGeneration({
      container,
      agentDef,
      context,
      vfs,
      emit: (event) => stream.push(event),
      transition: (state) => { context.currentState = state; },
      fetchImpl,
    });

    expect(requests[0]!.body.seconds).toBe(8);
  });

  test('an invalid per-request seconds falls back to the agent default', async () => {
    const agent: Agent = { ...AGENT, generation: { seconds: 6 } };
    const { context, container, agentDef } = makeHarness({
      agent,
      models: { 'imager-model': { provider: 'acme', model: 'video-1', kind: 'video' } },
      input: { generation: { seconds: 2.5 } },
    });
    const { fetchImpl, requests } = makeFetch({
      writeBytes: IMAGE_BYTES,
      frames: [JSON.stringify({ type: 'done', path: 'ignored', mime: 'video/mp4', bytes: 4 })],
    });

    await runGeneration({
      container,
      agentDef,
      context,
      vfs,
      emit: (event) => stream.push(event),
      transition: (state) => { context.currentState = state; },
      fetchImpl,
    });

    expect(requests[0]!.body.seconds).toBe(6);
  });

  test('neither a per-request nor an agent default sends no option at all', async () => {
    const video = makeHarness({
      models: { 'imager-model': { provider: 'acme', model: 'video-1', kind: 'video' } },
    });
    const videoFetch = makeFetch({
      writeBytes: IMAGE_BYTES,
      frames: [JSON.stringify({ type: 'done', path: 'ignored', mime: 'video/mp4', bytes: 4 })],
    });

    await runGeneration({
      container: video.container,
      agentDef: video.agentDef,
      context: video.context,
      vfs,
      emit: (event) => stream.push(event),
      transition: (state) => { video.context.currentState = state; },
      fetchImpl: videoFetch.fetchImpl,
    });

    expect('seconds' in videoFetch.requests[0]!.body).toBe(false);
    expect('size' in videoFetch.requests[0]!.body).toBe(false);
    expect('count' in videoFetch.requests[0]!.body).toBe(false);

    const image = makeHarness();
    const imageFetch = makeFetch({
      writeBytes: IMAGE_BYTES,
      frames: [JSON.stringify({ type: 'done', path: 'ignored', mime: 'image/png', bytes: 4 })],
    });

    await runGeneration({
      container: image.container,
      agentDef: image.agentDef,
      context: image.context,
      vfs,
      emit: (event) => stream.push(event),
      transition: (state) => { image.context.currentState = state; },
      fetchImpl: imageFetch.fetchImpl,
    });

    expect('count' in imageFetch.requests[0]!.body).toBe(false);
    expect('size' in imageFetch.requests[0]!.body).toBe(false);
  });

  test('a per-request count is sent for an image and dropped for a video', async () => {
    const image = makeHarness({ input: { generation: { count: 4 } } });
    const imageFetch = makeFetch({
      writeBytes: IMAGE_BYTES,
      frames: [JSON.stringify({ type: 'done', path: 'ignored', mime: 'image/png', bytes: 4 })],
    });

    await runGeneration({
      container: image.container,
      agentDef: image.agentDef,
      context: image.context,
      vfs,
      emit: (event) => stream.push(event),
      transition: (state) => { image.context.currentState = state; },
      fetchImpl: imageFetch.fetchImpl,
    });

    expect(imageFetch.requests[0]!.body.count).toBe(4);

    const video = makeHarness({
      models: { 'imager-model': { provider: 'acme', model: 'video-1', kind: 'video' } },
      input: { generation: { count: 4 } },
    });
    const videoFetch = makeFetch({
      writeBytes: IMAGE_BYTES,
      frames: [JSON.stringify({ type: 'done', path: 'ignored', mime: 'video/mp4', bytes: 4 })],
    });

    await runGeneration({
      container: video.container,
      agentDef: video.agentDef,
      context: video.context,
      vfs,
      emit: (event) => stream.push(event),
      transition: (state) => { video.context.currentState = state; },
      fetchImpl: videoFetch.fetchImpl,
    });

    expect('count' in videoFetch.requests[0]!.body).toBe(false);
  });

  test('voice is sent for speech and never for an image', async () => {
    const speech = makeHarness({
      models: { 'imager-model': { provider: 'acme', model: 'speech-1', kind: 'speech' } },
      input: { generation: { voice: 'alloy' } },
    });
    const speechFetch = makeFetch({
      writeBytes: IMAGE_BYTES,
      frames: [JSON.stringify({ type: 'done', path: 'ignored', mime: 'audio/mpeg', bytes: 4 })],
    });

    await runGeneration({
      container: speech.container,
      agentDef: speech.agentDef,
      context: speech.context,
      vfs,
      emit: (event) => stream.push(event),
      transition: (state) => { speech.context.currentState = state; },
      fetchImpl: speechFetch.fetchImpl,
    });

    expect(speechFetch.requests[0]!.body.voice).toBe('alloy');

    const image = makeHarness({ input: { generation: { voice: 'alloy' } } });
    const imageFetch = makeFetch({
      writeBytes: IMAGE_BYTES,
      frames: [JSON.stringify({ type: 'done', path: 'ignored', mime: 'image/png', bytes: 4 })],
    });

    await runGeneration({
      container: image.container,
      agentDef: image.agentDef,
      context: image.context,
      vfs,
      emit: (event) => stream.push(event),
      transition: (state) => { image.context.currentState = state; },
      fetchImpl: imageFetch.fetchImpl,
    });

    expect('voice' in imageFetch.requests[0]!.body).toBe(false);
  });

  test('an audio attachment of a video turn becomes audio_references', async () => {
    await Bun.write(vfs.resolveVirtual('artifacts/voice.mp3'), new Uint8Array([0x49, 0x44, 0x33]));

    const agent: Agent = { ...AGENT, agentId: 'filmer', model: 'filmer-model' };
    const { context, container, agentDef } = makeHarness({
      agent,
      models: { 'filmer-model': { provider: 'acme', model: 'video-1', kind: 'video' } },
      input: { attachmentIds: ['artifacts/voice.mp3'] },
    });
    const { fetchImpl, requests } = makeFetch({
      writeBytes: IMAGE_BYTES,
      frames: [JSON.stringify({ type: 'done', path: 'ignored', mime: 'video/mp4', bytes: 4 })],
    });

    await runGeneration({
      container,
      agentDef,
      context,
      vfs,
      emit: (event) => stream.push(event),
      transition: (state) => { context.currentState = state; },
      fetchImpl,
    });

    expect(requests[0]!.body.audio_references).toEqual([vfs.resolveVirtual('artifacts/voice.mp3')]);
    expect(requests[0]!.body.references).toEqual([]);
  });

  test('a done frame with three paths yields three artifacts', async () => {
    const { context, container, agentDef } = makeHarness();
    const { fetchImpl } = makeFetch({
      writeBytes: IMAGE_BYTES,
      frames: [JSON.stringify({
        type: 'done',
        path: '/tmp/aaa.png',
        paths: ['/tmp/aaa.png', '/tmp/bbb.png', '/tmp/ccc.png'],
        mime: 'image/png',
        bytes: 4,
      })],
    });

    await runGeneration({
      container,
      agentDef,
      context,
      vfs,
      emit: (event) => stream.push(event),
      transition: (state) => { context.currentState = state; },
      fetchImpl,
    });

    const message = context.frame.history.at(-1) as any;
    const artifacts = message.artifacts as GeneratedArtifact[];
    expect(artifacts).toHaveLength(3);
    expect(artifacts.map((artifact) => artifact.path.split('/').pop())).toEqual([
      'aaa.png', 'bbb.png', 'ccc.png',
    ]);
    for (const artifact of artifacts) {
      expect(artifact.status).toBe('done');
      expect(artifact.path.startsWith('artifacts/generated/')).toBe(true);
    }
    expect(artifacts[0]!.bytes).toBe(4);
    expect(artifacts[1]!.bytes).toBeNull();
    expect(artifacts[2]!.bytes).toBeNull();

    const finished = stream.events.find((event) => event.name === 'GENERATION_FINISHED');
    expect(finished.data.artifacts).toHaveLength(3);
    expect(finished.data.artifact.path).toBe(artifacts[0]!.path);

    const chunk = stream.events.find((event) => event.type === 'TEXT_MESSAGE_CHUNK');
    expect(chunk.delta).toBe(
      `Generated image: ${artifacts.map((artifact) => artifact.path).join(', ')}`,
    );
  });

  async function render(harness: ReturnType<typeof makeHarness>, mime = 'image/png') {
    const { fetchImpl, requests } = makeFetch({
      writeBytes: IMAGE_BYTES,
      frames: [JSON.stringify({ type: 'done', path: 'ignored', mime, bytes: 4 })],
    });

    await runGeneration({
      container: harness.container,
      agentDef: harness.agentDef,
      context: harness.context,
      vfs,
      emit: (event) => stream.push(event),
      transition: (state) => { harness.context.currentState = state; },
      fetchImpl,
    });

    expect(requests).toHaveLength(1);
    return requests[0]!.body;
  }

  const assistantImage = (path: string) => ({
    role: 'assistant',
    content: `Generated image: ${path}`,
    artifacts: [
      { kind: 'image', status: 'done', path },
    ],
  }) as any;

  test('a single user message keeps the plain prompt and sends no history references', async () => {
    const harness = makeHarness({ history: [{ role: 'user', content: 'a cat' } as any] });
    const body = await render(harness);

    expect(body.prompt).toBe('You are an image maker.\n\na cat');
    expect('history_references' in body).toBe(false);

    const { context, agentDef } = harness;
    expect(buildGenerationPrompt(agentDef.system_prompt, context)).toBe(
      'You are an image maker.\n\na cat',
    );
    expect(await collectHistoryImages(vfs, context, [])).toEqual([]);
  });

  test('prior turns are summarised before the latest request', async () => {
    const harness = makeHarness({
      history: [
        { role: 'system', content: 'be nice' } as any,
        { role: 'user', content: 'draw a cat' } as any,
        { role: 'assistant', content: '', tool_calls: [{ id: 't1' }] } as any,
        assistantImage('artifacts/generated/image-1.png'),
        { role: 'user', content: 'make it blue' } as any,
      ],
    });
    const body = await render(harness);

    const prompt = body.prompt as string;
    expect(prompt.startsWith('You are an image maker.\n\nConversation so far:\n')).toBe(true);
    expect(prompt).toContain('User: draw a cat');
    expect(prompt).toContain('Assistant: Generated image: artifacts/generated/image-1.png');
    expect(prompt).toContain('Latest request:\nmake it blue');
    // System messages and tool-call-only turns are not part of the transcript.
    expect(prompt).not.toContain('be nice');
    expect(prompt).not.toContain('Assistant: \n');

    const built = buildGenerationPrompt('You are an image maker.', harness.context);
    expect(built).toBe(
      'You are an image maker.\n\nConversation so far:\n'
      + 'User: draw a cat\n'
      + 'Assistant: Generated image: artifacts/generated/image-1.png\n\n'
      + 'Latest request:\nmake it blue',
    );
  });

  test('history images are collected newest first and existing files only', async () => {
    await Bun.write(vfs.resolveVirtual('artifacts/generated/image-1.png'), IMAGE_BYTES);
    await Bun.write(vfs.resolveVirtual('artifacts/attached.png'), IMAGE_BYTES);
    const dataUrl = 'data:image/png;base64,AAAA';

    const harness = makeHarness({
      history: [
        { role: 'user', content: 'draw a cat' } as any,
        assistantImage('artifacts/generated/image-1.png'),
        {
          role: 'user',
          content: [
            { type: 'text', text: '[ATTACHED] cat.png — artifacts/attached.png (image/png) — ok' },
            { type: 'text', text: '[ATTACHED] notes.txt — artifacts/notes.txt (text/plain) — ok' },
            { type: 'image_url', image_url: { url: dataUrl } },
            { type: 'text', text: 'and this one' },
          ],
        } as any,
        {
          role: 'assistant',
          content: 'Generated image',
          artifacts: [
            { kind: 'video', status: 'done', path: 'artifacts/generated/video-1.mp4' },
            { kind: 'image', status: 'pending', path: 'artifacts/generated/pending.png' },
            { kind: 'image', status: 'done', path: 'artifacts/generated/missing.png' },
          ],
        } as any,
        { role: 'user', content: 'make it blue' } as any,
      ],
      input: { references: ['artifacts/attached.png'] },
    });
    const body = await render(harness);

    expect(body.references).toEqual([vfs.resolveVirtual('artifacts/attached.png')]);
    expect(body.history_references).toEqual([
      dataUrl,
      vfs.resolveVirtual('artifacts/generated/image-1.png'),
    ]);
  });

  test('at most MAX_HISTORY_IMAGES history images are sent', async () => {
    const history: any[] = [{ role: 'user', content: 'draw a cat' }];
    const paths: string[] = [];
    for (let i = 0; i < 8; i++) {
      const vpath = `artifacts/generated/image-${i}.png`;
      await Bun.write(vfs.resolveVirtual(vpath), IMAGE_BYTES);
      paths.push(vpath);
      history.push(assistantImage(vpath));
    }
    history.push({ role: 'user', content: 'make it blue' });

    const harness = makeHarness({ history });
    const body = await render(harness);

    expect(MAX_HISTORY_IMAGES).toBe(6);
    expect(body.history_references).toHaveLength(6);
    expect(body.history_references[0]).toBe(vfs.resolveVirtual(paths[7]!));
    expect(body.history_references[5]).toBe(vfs.resolveVirtual(paths[2]!));
  });

  test('a speech turn never sends history references', async () => {
    await Bun.write(vfs.resolveVirtual('artifacts/generated/image-1.png'), IMAGE_BYTES);

    const harness = makeHarness({
      models: { 'imager-model': { provider: 'acme', model: 'speech-1', kind: 'speech' } },
      history: [
        { role: 'user', content: 'draw a cat' } as any,
        assistantImage('artifacts/generated/image-1.png'),
        { role: 'user', content: 'say it out loud' } as any,
      ],
    });
    const body = await render(harness, 'audio/mpeg');

    expect('history_references' in body).toBe(false);
    // The image is still not a speech reference.
    expect(body.references).toEqual([]);
  });
});

describe('AgentToolManager.getAgentAsToolDefinition', () => {
  const agents: Record<string, Agent> = {
    imager: { ...AGENT },
    filmer: { ...AGENT, agentId: 'filmer', model: 'filmer-model' },
    talker: { ...AGENT, agentId: 'talker', model: 'talker-model' },
    chatter: { ...AGENT, agentId: 'chatter', model: 'chat-model' },
  };
  const models: Record<string, ModelConfig> = {
    'imager-model': IMAGE_MODEL,
    'filmer-model': { provider: 'acme', model: 'video-1', kind: 'video' },
    'talker-model': { provider: 'acme', model: 'speech-1', kind: 'speech' },
    'chat-model': { provider: 'acme', model: 'gpt-x' },
  };

  test('only image and video children are offered a references argument', async () => {
    const container = {
      agentManager: { agents },
      modelManager: { load: (name: string) => models[name] },
    };
    const manager = new AgentToolManager(container as any);
    const tools = await manager.getAgentAsToolDefinition(['imager', 'filmer', 'talker', 'chatter']);
    const byName = new Map(tools.map((tool) => [tool.function.name, tool]));

    const hasReferences = (name: string): boolean =>
      'references' in ((byName.get(name)!.function.parameters as any).properties);

    expect(hasReferences('agent_imager')).toBe(true);
    expect(hasReferences('agent_filmer')).toBe(true);
    expect(hasReferences('agent_talker')).toBe(false);
    expect(hasReferences('agent_chatter')).toBe(false);
  });

  test('a child is offered only the generation options its kind understands', async () => {
    const container = {
      agentManager: { agents },
      modelManager: { load: (name: string) => models[name] },
    };
    const manager = new AgentToolManager(container as any);
    const tools = await manager.getAgentAsToolDefinition(['imager', 'filmer', 'talker', 'chatter']);
    const byName = new Map(tools.map((tool) => [tool.function.name, tool]));
    const properties = (name: string): Record<string, any> =>
      (byName.get(name)!.function.parameters as any).properties;

    const video = properties('agent_filmer');
    expect('seconds' in video).toBe(true);
    expect('size' in video).toBe(true);
    expect('count' in video).toBe(false);
    expect('voice' in video).toBe(false);

    const image = properties('agent_imager');
    expect('size' in image).toBe(true);
    expect('count' in image).toBe(true);
    expect('seconds' in image).toBe(false);
    expect('voice' in image).toBe(false);

    const speech = properties('agent_talker');
    expect('voice' in speech).toBe(true);
    expect('size' in speech).toBe(false);
    expect('count' in speech).toBe(false);
    expect('seconds' in speech).toBe(false);

    const chat = properties('agent_chatter');
    for (const option of ['size', 'seconds', 'count', 'voice']) {
      expect(option in chat).toBe(false);
    }
  });
});

describe('hydrateArtifactHistory', () => {
  let dir: string;
  let vfs: VirtualFileSystem;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'podlet-artifact-hydrate-'));
    vfs = new VirtualFileSystem(dir, RUN_ID);
    await vfs.ensureRunRoot();
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const imageArtifact: GeneratedArtifact = {
    id: 'a1',
    kind: 'image',
    model: 'acme/image-1',
    path: 'artifacts/generated/image-1.png',
    mime: 'image/png',
    bytes: 4,
    status: 'done',
    prompt: 'a cat',
    stage: 'rendering',
    startedAt: 1,
    jobId: null,
    error: null,
  };

  test('strips artifacts and names them in text when the model takes no images', async () => {
    const history: any[] = [
      { role: 'user', content: 'draw a cat' },
      { role: 'assistant', content: 'Generated image: artifacts/generated/image-1.png', artifacts: [imageArtifact] },
    ];

    const output = await hydrateArtifactHistory(history, vfs, {
      image: false, video: false, audio: false, file: false,
    });

    expect(output).toHaveLength(2);
    for (const message of output) {
      expect('artifacts' in message).toBe(false);
    }

    const content = (output[1] as any).content as any[];
    expect(content[0]).toEqual({ type: 'text', text: 'Generated image: artifacts/generated/image-1.png' });
    expect(content[1]).toEqual({ type: 'text', text: '[Generated image: artifacts/generated/image-1.png]' });

    // Input history is untouched.
    expect(history[1].artifacts).toHaveLength(1);
  });

  test('with image input, image parts go into a follow-up user message', async () => {
    // Prepare the real file so `imagePart` reads and decodes it; only the
    // decode step (`prepareImage`) is stubbed, since the bytes are not a real
    // PNG.
    const realPath = vfs.resolveVirtual(imageArtifact.path);
    await Bun.write(realPath, new Uint8Array([0x89, 0x50, 0x4e, 0x47]));

    const vision = await import('../src/system/vision');
    mock.module('../src/system/vision', () => ({
      ...vision,
      prepareImage: async (bytes: Uint8Array) => ({
        ok: true as const,
        bytes,
        mime: 'image/png' as const,
        width: 1,
        height: 1,
        sourceWidth: 1,
        sourceHeight: 1,
        sha: 'stub-sha',
        tokensEst: 1,
      }),
    }));

    try {
      const history: any[] = [
        { role: 'user', content: 'draw a cat' },
        {
          role: 'assistant',
          content: 'Generated image: artifacts/generated/image-1.png',
          artifacts: [imageArtifact, { ...imageArtifact, id: 'a2', path: 'artifacts/generated/image-2.png' }],
        },
      ];
      await Bun.write(vfs.resolveVirtual('artifacts/generated/image-2.png'), new Uint8Array([1, 2, 3]));

      const output = await hydrateArtifactHistory(history, vfs, {
        image: true, video: false, audio: false, file: false,
      });

      // Assistant message keeps its text and gains no image part.
      for (const message of output) {
        if (message.role !== 'assistant') continue;
        const content = (message as any).content;
        const parts = Array.isArray(content) ? content : [{ type: 'text', text: content }];
        expect(parts.some((part: any) => part.type === 'image_url')).toBe(false);
      }

      // Assistant message, then one user message carrying every image.
      expect(output).toHaveLength(3);
      expect(output[1]!.role).toBe('assistant');
      const user = output[2] as any;
      expect(user.role).toBe('user');
      expect(user.content[0]).toEqual({
        type: 'text',
        text: 'Images generated earlier in this conversation:',
      });

      const imageParts = user.content.filter((part: any) => part.type === 'image_url');
      expect(imageParts).toHaveLength(2);
      const last = user.content.at(-1);
      expect(last.type).toBe('text');
      expect(last.text).toContain('do not write OCR');
    } finally {
      mock.restore();
    }
  });

  test('video and speech artifacts always become a text notice', async () => {
    const history: any[] = [
      {
        role: 'assistant',
        content: 'Generated video',
        artifacts: [
          { ...imageArtifact, id: 'v1', kind: 'video', path: 'artifacts/generated/video-1.mp4' },
          { ...imageArtifact, id: 's1', kind: 'speech', path: 'artifacts/generated/speech-1.mp3' },
        ],
      },
    ];

    const output = await hydrateArtifactHistory(history, vfs, {
      image: true, video: true, audio: true, file: true,
    });

    const content = (output[0] as any).content as any[];
    expect(content).toEqual([
      { type: 'text', text: 'Generated video' },
      { type: 'text', text: '[Generated video: artifacts/generated/video-1.mp4]' },
      { type: 'text', text: '[Generated speech: artifacts/generated/speech-1.mp3]' },
    ]);
  });
});
