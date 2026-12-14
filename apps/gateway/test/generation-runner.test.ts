import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VirtualFileSystem } from '../src/system/sandbox';
import { runGeneration } from '../src/agent-loop/generation-runner';
import { hydrateArtifactHistory } from '../src/system/artifact-hydrate';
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
