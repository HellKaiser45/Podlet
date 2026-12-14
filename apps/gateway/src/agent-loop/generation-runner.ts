import { rename } from 'node:fs/promises';
import { randomUUIDv7 } from 'bun';
import { EventType } from '@ag-ui/core';
import {
  Agent,
  AgentState,
  CustomBaseEvent,
  ExecutionContext,
  GeneratedArtifact,
  LiteLLMMessage,
  ModelConfig,
  ModelKind,
} from '../types';
import type { VirtualFileSystem } from '../system/sandbox';

/**
 * The slice of AppContainer the runner needs. Kept structural so a unit test can
 * hand over a stub instead of a booted gateway.
 */
export interface GenerationContainer {
  modelManager: { load(name: string): ModelConfig | undefined };
  initConfig: { podletDir: string; llmApiUrl: string };
  eventManager: Record<string, { isClosed?: () => boolean } | undefined>;
}

export interface GenerationRunnerOptions {
  container: GenerationContainer;
  agentDef: Agent;
  context: ExecutionContext;
  vfs: VirtualFileSystem;
  /** Push one event towards the client (the chat loop's own `emit`). */
  emit: (event: CustomBaseEvent) => void;
  /** Move the state machine, so the loop still emits its STEP_* events. */
  transition: (state: AgentState) => void;
  /** Injected for tests; defaults to the global fetch. */
  fetchImpl?: typeof fetch;
}

/** Canonical file extension per generator kind. */
const KIND_EXT: Record<ModelKind, string> = {
  image: 'png',
  speech: 'mp3',
  video: 'mp4',
};

/** Extension a `done` frame's mime implies, when it differs from the default. */
const MIME_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/ogg': 'ogg',
};

const IMAGE_EXT = /\.(png|jpe?g|webp|gif|bmp|svg)$/i;

function customEvent(agentId: string, name: string, data: Record<string, unknown>): CustomBaseEvent {
  return { AgentId: agentId, type: 'CUSTOM', name, data } as unknown as CustomBaseEvent;
}

/**
 * The text of the last `user` message in history. Attachment notices produced by
 * `generateContentBlock` (`[ATTACHED] ...`) carry paths and mime types, not the
 * user's words, so they are skipped.
 */
function lastUserText(context: ExecutionContext): string {
  const history = context.frame.history;
  for (let i = history.length - 1; i >= 0; i--) {
    const message = history[i]!;
    if (message.role !== 'user') continue;

    const content = (message as { content?: unknown }).content;
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';

    const texts: string[] = [];
    for (const part of content) {
      if (!part || typeof part !== 'object') continue;
      if ((part as { type?: unknown }).type !== 'text') continue;
      const text = (part as { text?: unknown }).text;
      if (typeof text !== 'string') continue;
      if (text.startsWith('[ATTACHED]')) continue;
      texts.push(text);
    }
    return texts.join('\n\n');
  }
  return '';
}

/** True when the virtual path holds an image, by mime type or by extension. */
function isImagePath(vfs: VirtualFileSystem, vpath: string): boolean {
  try {
    const file = vfs.getFile(vpath);
    if (typeof file.type === 'string' && file.type.startsWith('image/')) return true;
  } catch {
    return false;
  }
  return IMAGE_EXT.test(vpath);
}

/** Absolute local paths of the images that actually exist; the rest are skipped. */
async function resolveReferences(vfs: VirtualFileSystem, vpaths: string[]): Promise<string[]> {
  const references: string[] = [];
  for (const vpath of vpaths) {
    if (typeof vpath !== 'string' || vpath.length === 0) continue;
    if (!isImagePath(vfs, vpath)) continue;

    try {
      const absolute = vfs.resolveVirtual(vpath);
      if (!(await Bun.file(absolute).exists())) {
        console.warn(`[generation] reference ${vpath} does not exist — skipped`);
        continue;
      }
      references.push(absolute);
    } catch (err) {
      console.warn(`[generation] reference ${vpath} could not be resolved — skipped:`, err);
    }
  }
  return references;
}

/**
 * Render media for a generator agent (image / video / speech) through the
 * Python service's SSE route, then leave the turn exactly where a chat turn
 * would leave it: one assistant history message and a terminal state.
 *
 * Never throws: every failure becomes GENERATION_FAILED + RUN_ERROR.
 */
export async function runGeneration(options: GenerationRunnerOptions): Promise<void> {
  const { container, agentDef, context, vfs, emit, transition } = options;
  const fetchImpl = options.fetchImpl ?? fetch;

  const runId = context.input.runId;
  const model = container.modelManager.load(agentDef.model);
  const kind = model?.kind;

  const messageId = randomUUIDv7();

  if (!model || !kind) {
    const message = `Model "${agentDef.model}" is not a generator model`;
    emit(customEvent(agentDef.agentId, 'GENERATION_FAILED', { messageId, artifact: null }));
    context.error = message;
    emit({ AgentId: agentDef.agentId, type: EventType.RUN_ERROR, message });
    transition(AgentState.FAILED);
    return;
  }

  const prompt = `${agentDef.system_prompt}\n\n${lastUserText(context)}`;

  const artifact: GeneratedArtifact = {
    id: randomUUIDv7(),
    kind,
    model: `${model.provider}/${model.model}`,
    path: '',
    mime: null,
    bytes: null,
    status: 'pending',
    prompt,
    stage: null,
    startedAt: Date.now(),
    jobId: null,
    error: null,
  };

  const controller = new AbortController();
  const isClosed = (): boolean => {
    const stream = container.eventManager[runId];
    return stream?.isClosed?.() === true;
  };

  let outPath = '';
  let vpath = '';

  try {
    // The loop created the run root in INITIALIZING; a sub-agent's first turn
    // may not have, and the file is written into it.
    await vfs.ensureRunRoot();

    const ext = KIND_EXT[kind];
    vpath = `artifacts/generated/${kind}-${Date.now()}.${ext}`;
    outPath = vfs.resolveVirtual(vpath);
    artifact.path = vpath;

    // `{ ...artifact }`: the event stream serialises at yield time, so the live
    // object would be seen with its later state (a STARTED event as `done`).
    emit(customEvent(agentDef.agentId, 'GENERATION_STARTED', { messageId, artifact: { ...artifact } }));

    const candidates = [
      ...(context.input.references ?? []),
      ...(context.input.attachmentIds ?? []),
    ];
    let references = await resolveReferences(vfs, candidates);
    if (kind === 'video') references = references.slice(0, 1);
    else if (kind === 'speech') references = [];

    const requestBody: Record<string, unknown> = {
      kind,
      provider: model.provider,
      model: model.model,
      prompt,
      configpath: container.initConfig.podletDir,
      references,
      out_path: outPath,
    };
    if (model.api_key_name) requestBody.api_key_name = model.api_key_name;
    if (model.base_url) requestBody.base_url = model.base_url;
    if (model.request_body) requestBody.request_body = model.request_body;

    const generation = agentDef.generation;
    if (generation?.size) requestBody.size = generation.size;
    if (generation?.seconds) requestBody.seconds = generation.seconds;
    if (generation?.voice) requestBody.voice = generation.voice;

    const url = container.initConfig.llmApiUrl.replace(/\/$/, '') + '/generate/stream';

    // No Bun `timeout`: a video job may render for many minutes. Idle time
    // between frames is covered by the route's keep-alive comment frames.
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'text/event-stream',
      },
      body: JSON.stringify(requestBody),
      signal: controller.signal,
    });

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(text.trim() || `Generation request failed with status ${response.status}`);
    }
    if (!response.body) {
      throw new Error('Generation response had no body');
    }

    let failure: string | null = null;
    let doneFrame: { mime: string | null; bytes: number | null } | null = null;
    let cancelled = false;

    const handleFrame = (raw: string): void => {
      let event: unknown;
      try {
        event = JSON.parse(raw);
      } catch {
        return;
      }
      if (!event || typeof event !== 'object') return;

      const frame = event as Record<string, unknown>;

      if (frame.type === 'stage') {
        if (typeof frame.stage === 'string') artifact.stage = frame.stage;
        if (typeof frame.job_id === 'string' && frame.job_id.length > 0) {
          artifact.jobId = frame.job_id;
        }
        emit(customEvent(agentDef.agentId, 'GENERATION_PROGRESS', {
          messageId,
          artifactId: artifact.id,
          stage: artifact.stage,
          elapsedS: typeof frame.elapsed_s === 'number' ? frame.elapsed_s : null,
          providerStatus: typeof frame.provider_status === 'string' ? frame.provider_status : null,
          pct: typeof frame.pct === 'number' ? frame.pct : null,
          jobId: artifact.jobId,
        }));
        return;
      }

      if (frame.type === 'done') {
        doneFrame = {
          mime: typeof frame.mime === 'string' ? frame.mime : null,
          bytes: typeof frame.bytes === 'number' ? frame.bytes : null,
        };
        return;
      }

      if (frame.type === 'error') {
        failure = typeof frame.message === 'string' && frame.message.length > 0
          ? frame.message
          : 'Generation failed';
      }
    };

    const decoder = new TextDecoder();
    let buffer = '';

    stream: for await (const chunk of response.body) {
      buffer += decoder.decode(chunk as Uint8Array);
      const parts = buffer.split('\n\n');
      buffer = parts.pop() ?? '';

      for (const part of parts) {
        const frame = part.trim();
        // `: keep-alive` and anything else that is not a data frame.
        if (!frame.startsWith('data: ')) continue;

        const data = frame.slice(6);
        if (data === '[DONE]') break stream;

        handleFrame(data);

        if (isClosed()) {
          cancelled = true;
          controller.abort();
          break stream;
        }
        if (failure !== null || doneFrame !== null) break stream;
      }
    }

    // A final frame that arrived without its trailing blank line.
    const tail = buffer.trim();
    if (!cancelled && failure === null && doneFrame === null && tail.startsWith('data: ')) {
      const data = tail.slice(6);
      if (data !== '[DONE]') handleFrame(data);
    }

    if (cancelled) {
      throw new Error('Generation cancelled: the client disconnected');
    }
    if (failure !== null) {
      throw new Error(failure);
    }
    if (doneFrame === null) {
      throw new Error('Generation stream ended without a done frame');
    }

    // The route wrote the file; adopt the extension its mime implies when it
    // differs from the one we asked for (png asked, jpeg rendered).
    const done = doneFrame as { mime: string | null; bytes: number | null };
    const mime = done.mime;
    const canonical = mime ? MIME_EXT[mime] : undefined;
    const currentExt = vpath.split('.').pop() ?? '';
    if (canonical && canonical !== currentExt) {
      const renamedVpath = vpath.replace(/\.[^./]+$/, `.${canonical}`);
      try {
        await rename(outPath, vfs.resolveVirtual(renamedVpath));
        vpath = renamedVpath;
        outPath = vfs.resolveVirtual(renamedVpath);
      } catch (err) {
        console.warn(`[generation] could not rename ${vpath} on disk:`, err);
      }
    }

    artifact.path = vpath;
    artifact.mime = mime;
    artifact.bytes = done.bytes;
    artifact.status = 'done';
    artifact.error = null;

    emit(customEvent(agentDef.agentId, 'GENERATION_FINISHED', { messageId, artifact: { ...artifact } }));

    const fallback = `Generated ${kind}: ${vpath}`;
    const assistantMessage = {
      role: 'assistant',
      content: fallback,
      artifacts: [artifact],
    } as unknown as LiteLLMMessage;
    context.frame.history.push(assistantMessage);

    emit({
      AgentId: agentDef.agentId,
      type: EventType.TEXT_MESSAGE_CHUNK,
      message_id: messageId,
      role: 'assistant',
      delta: fallback,
    } as unknown as CustomBaseEvent);

    transition(AgentState.COMPLETED);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);

    artifact.status = 'error';
    artifact.error = message;
    artifact.path = vpath || artifact.path;

    console.error('[generation] runGeneration failed:', error);

    emit(customEvent(agentDef.agentId, 'GENERATION_FAILED', { messageId, artifact: { ...artifact } }));
    context.error = message;
    emit({ AgentId: agentDef.agentId, type: EventType.RUN_ERROR, message });
    transition(AgentState.FAILED);
  } finally {
    if (!controller.signal.aborted) controller.abort();
  }
}
