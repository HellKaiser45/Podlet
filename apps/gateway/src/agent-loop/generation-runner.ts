import { rename } from 'node:fs/promises';
import { basename } from 'node:path';
import { randomUUIDv7 } from 'bun';
import { EventType } from '@ag-ui/core';
import {
  Agent,
  AgentGeneration,
  AgentState,
  CustomBaseEvent,
  ExecutionContext,
  GeneratedArtifact,
  LiteLLMMessage,
  ModelConfig,
  ModelKind,
} from '../types';
import type { VirtualFileSystem } from '../system/sandbox';
import { coreHeaders } from '../auth';

/**
 * The slice of AppContainer the runner needs. Kept structural so a unit test can
 * hand over a stub instead of a booted gateway.
 */
export interface GenerationContainer {
  modelManager: { load(name: string): ModelConfig | undefined };
  initConfig: { podletDir: string; llmApiUrl: string; coreSecret?: string };
  eventManager: Record<string, { signal?: AbortSignal } | undefined>;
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
const AUDIO_EXT = /\.(mp3|wav|ogg|m4a|flac)$/i;

/**
 * A virtual path to a generated or workspace image mentioned in a prompt, e.g.
 * "animate artifacts/generated/image-123.png".
 */
const PROMPT_IMAGE_PATH = /(?:artifacts|workspace|files)\/[\w./-]+\.(?:png|jpe?g|webp|gif|bmp)/gi;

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

/** How many earlier turns' images are sent to the route. */
export const MAX_HISTORY_IMAGES = 6;

/** How many earlier messages are summarised into the prompt. */
const MAX_HISTORY_MESSAGES = 6;

/** Longest a single summarised message may be, in characters. */
const MAX_HISTORY_CHARS = 500;

/**
 * An attachment notice produced by `generateContentBlock`:
 * `[ATTACHED] <name> — <vpath> (<mime>) — <reason>`.
 */
const ATTACHED_NOTICE = /^\[ATTACHED\]\s+.*?\s+—\s+(\S+)\s+\(([^)\s]+)\)/;

type UnknownRecord = Record<string, unknown>;

/** The object content parts of a message; empty for a string content. */
function contentParts(message: unknown): UnknownRecord[] {
  if (!message || typeof message !== 'object') return [];
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) return [];
  return content.filter((part): part is UnknownRecord => !!part && typeof part === 'object');
}

/** The user's words in one message: its text parts minus `[ATTACHED]` notices. */
function userMessageText(message: unknown): string {
  if (!message || typeof message !== 'object') return '';
  const content = (message as { content?: unknown }).content;
  if (typeof content === 'string') return content;

  const texts: string[] = [];
  for (const part of contentParts(message)) {
    if (part.type !== 'text') continue;
    const text = part.text;
    if (typeof text !== 'string') continue;
    if (text.startsWith('[ATTACHED]')) continue;
    texts.push(text);
  }
  return texts.join('\n\n');
}

/** The text of one assistant message: its content string, or its text parts. */
function assistantMessageText(message: unknown): string {
  if (!message || typeof message !== 'object') return '';
  const content = (message as { content?: unknown }).content;
  if (typeof content === 'string') return content;

  const texts: string[] = [];
  for (const part of contentParts(message)) {
    if (part.type !== 'text') continue;
    const text = part.text;
    if (typeof text !== 'string') continue;
    texts.push(text);
  }
  return texts.join('\n\n');
}

/** True when the assistant message carries tool calls and nothing else. */
function isToolCallOnly(message: unknown): boolean {
  if (!message || typeof message !== 'object') return false;
  const toolCalls = (message as { tool_calls?: unknown }).tool_calls;
  if (!Array.isArray(toolCalls) || toolCalls.length === 0) return false;
  return assistantMessageText(message).trim().length === 0;
}

/** Index of the last `user` message, or -1 when there is none. */
function lastUserIndex(history: readonly unknown[]): number {
  for (let i = history.length - 1; i >= 0; i--) {
    const role = (history[i] as { role?: unknown } | undefined)?.role;
    if (role === 'user') return i;
  }
  return -1;
}

function truncateHistoryText(text: string): string {
  return text.length > MAX_HISTORY_CHARS ? text.slice(0, MAX_HISTORY_CHARS) : text;
}

/**
 * The prompt for one generator run. A conversation whose first turn is this one
 * keeps the plain `system_prompt + user text` prompt; a follow-up also carries a
 * compact transcript of the turns before it, so "make it blue" has something to
 * refer back to.
 */
export function buildGenerationPrompt(systemPrompt: string, context: ExecutionContext): string {
  const history = context.frame.history as readonly unknown[];
  const userText = lastUserText(context);

  const index = lastUserIndex(history);
  const prior = index > 0 ? history.slice(0, index) : [];

  const lines: string[] = [];
  for (const message of prior) {
    const role = (message as { role?: unknown }).role;
    if (role === 'user') {
      lines.push(`User: ${truncateHistoryText(userMessageText(message))}`);
    } else if (role === 'assistant') {
      if (isToolCallOnly(message)) continue;
      lines.push(`Assistant: ${truncateHistoryText(assistantMessageText(message))}`);
    }
  }

  const recent = lines.slice(-MAX_HISTORY_MESSAGES);
  if (recent.length === 0) return `${systemPrompt}\n\n${userText}`;

  return `${systemPrompt}\n\nConversation so far:\n${recent.join('\n')}\n\nLatest request:\n${userText}`;
}

/**
 * Images from the turns before the current user message, newest first: images a
 * generator wrote earlier, images the user attached earlier (any mime mismatch
 * is the VFS's business, the notice already says `image/…`), and inline data
 * URLs. Entries already handed over as `references` are left out, and the list
 * is capped at `MAX_HISTORY_IMAGES`.
 */
export async function collectHistoryImages(
  vfs: VirtualFileSystem,
  context: ExecutionContext,
  references: readonly string[] = [],
): Promise<string[]> {
  const history = context.frame.history as readonly unknown[];
  const index = lastUserIndex(history);
  if (index <= 0) return [];

  const excluded = new Set<string>(references);
  const seen = new Set<string>();
  const collected: string[] = [];

  const resolveExisting = async (vpath: string): Promise<string | null> => {
    try {
      const absolute = vfs.resolveVirtual(vpath);
      return (await Bun.file(absolute).exists()) ? absolute : null;
    } catch {
      return null;
    }
  };

  const keep = (value: string | null): void => {
    if (value === null) return;
    if (excluded.has(value) || seen.has(value)) return;
    seen.add(value);
    collected.push(value);
  };

  for (let i = index - 1; i >= 0; i--) {
    if (collected.length >= MAX_HISTORY_IMAGES) break;
    const message = history[i] as UnknownRecord | undefined;
    const role = message?.role;

    if (role === 'assistant') {
      const artifacts = Array.isArray(message?.artifacts) ? (message.artifacts as unknown[]) : [];
      for (const entry of artifacts) {
        if (collected.length >= MAX_HISTORY_IMAGES) break;
        if (!entry || typeof entry !== 'object') continue;
        const artifact = entry as UnknownRecord;
        if (artifact.kind !== 'image' || artifact.status !== 'done') continue;
        const vpath = artifact.path;
        if (typeof vpath !== 'string' || vpath.length === 0) continue;
        keep(await resolveExisting(vpath));
      }
      continue;
    }

    if (role !== 'user') continue;

    for (const part of contentParts(message)) {
      if (collected.length >= MAX_HISTORY_IMAGES) break;

      if (part.type === 'text') {
        const text = part.text;
        if (typeof text !== 'string') continue;
        const match = ATTACHED_NOTICE.exec(text);
        if (!match) continue;
        const vpath = match[1];
        const mime = match[2];
        if (!vpath || !mime || !mime.startsWith('image/')) continue;
        keep(await resolveExisting(vpath));
        continue;
      }

      if (part.type === 'image_url') {
        const imageUrl = part.image_url;
        if (!imageUrl || typeof imageUrl !== 'object') continue;
        const url = (imageUrl as UnknownRecord).url;
        if (typeof url !== 'string') continue;
        if (!url.startsWith('data:image/')) continue;
        keep(url);
      }
    }
  }

  return collected;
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

/** True when the virtual path holds audio, by mime type or by extension. */
function isAudioPath(vfs: VirtualFileSystem, vpath: string): boolean {
  try {
    const file = vfs.getFile(vpath);
    if (typeof file.type === 'string' && file.type.startsWith('audio/')) return true;
  } catch {
    return false;
  }
  return AUDIO_EXT.test(vpath);
}

/** Virtual image paths mentioned in a prompt, deduplicated (extension-insensitive). */
function promptImagePaths(text: string): string[] {
  const seen = new Set<string>();
  const paths: string[] = [];
  for (const match of text.matchAll(PROMPT_IMAGE_PATH)) {
    const vpath = match[0];
    const key = vpath.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    paths.push(vpath);
  }
  return paths;
}

/** Drop empty / non-string / repeated entries, keeping the first occurrence. */
function dedupeVpaths(vpaths: readonly unknown[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const vpath of vpaths) {
    if (typeof vpath !== 'string') continue;
    const trimmed = vpath.trim();
    if (trimmed.length === 0) continue;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/**
 * Absolute local paths of the files that exist and pass `accept`; the rest are
 * skipped silently when they are the wrong kind, with a warning when they are
 * the right kind but missing.
 */
async function resolveFiles(
  vfs: VirtualFileSystem,
  vpaths: string[],
  accept: (vfs: VirtualFileSystem, vpath: string) => boolean,
): Promise<string[]> {
  const resolved: string[] = [];
  const seen = new Set<string>();

  for (const vpath of vpaths) {
    if (!accept(vfs, vpath)) continue;

    try {
      const absolute = vfs.resolveVirtual(vpath);
      if (!(await Bun.file(absolute).exists())) {
        console.warn(`[generation] reference ${vpath} does not exist — skipped`);
        continue;
      }
      if (seen.has(absolute)) continue;
      seen.add(absolute);
      resolved.push(absolute);
    } catch (err) {
      console.warn(`[generation] reference ${vpath} could not be resolved — skipped:`, err);
    }
  }
  return resolved;
}

/** Absolute local paths of the images that actually exist; the rest are skipped. */
async function resolveReferences(vfs: VirtualFileSystem, vpaths: string[]): Promise<string[]> {
  return resolveFiles(vfs, vpaths, isImagePath);
}

/** Absolute local paths of the audio files that actually exist. */
async function resolveAudioReferences(vfs: VirtualFileSystem, vpaths: string[]): Promise<string[]> {
  return resolveFiles(vfs, vpaths, isAudioPath);
}

/**
 * An optional integer request field. Agents saved before the numeric contract
 * still store strings ("5"), so a string is coerced first; anything that is not
 * a finite integer at or above `min` is dropped.
 */
function optionalInteger(value: unknown, min: number): number | null {
  if (value === undefined || value === null || value === '') return null;
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < min) return null;
  return n;
}

/** A non-blank string, or null. */
function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return value.trim().length > 0 ? value : null;
}

/** True when the caller actually supplied a value for the field. */
function isSupplier(value: unknown): boolean {
  return value !== undefined && value !== null && value !== '';
}

/**
 * An integer request field: the per-call value wins, an invalid per-call value
 * is dropped with a warning and lets the agent default apply, and an absent
 * value leaves the field out entirely so the provider default is used.
 */
function pickInteger(name: string, request: unknown, fallback: unknown, min: number): number | null {
  const fromRequest = optionalInteger(request, min);
  if (fromRequest !== null) return fromRequest;
  if (isSupplier(request)) {
    console.warn(
      `[generation] per-request ${name} ${JSON.stringify(request)} is not a whole number >= ${min} — ignored`,
    );
  }
  return optionalInteger(fallback, min);
}

/**
 * The generation options to send for one run of a generator agent: each field
 * comes from the per-call request first, then the agent's stored default, and
 * is left out when neither has one (the Python side then falls back to the
 * model's `request_body` / the provider default).
 *
 * Only the options a kind understands are emitted: `size` + `seconds` for
 * video, `size` + `count` for image, `voice` for speech.
 */
export function resolveGenerationOptions(
  kind: ModelKind,
  request?: AgentGeneration,
  defaults?: AgentGeneration,
): Record<string, unknown> {
  const resolved: Record<string, unknown> = {};

  const wantsSize = kind === 'image' || kind === 'video';
  if (wantsSize) {
    const size = nonEmptyString(request?.size) ?? nonEmptyString(defaults?.size);
    if (size !== null) resolved.size = size;
  }

  if (kind === 'video') {
    const seconds = pickInteger('seconds', request?.seconds, defaults?.seconds, 1);
    if (seconds !== null) resolved.seconds = seconds;
  }

  if (kind === 'image') {
    const count = pickInteger('count', request?.count, defaults?.count, 1);
    if (count !== null) resolved.count = count;
  }

  if (kind === 'speech') {
    const voice = nonEmptyString(request?.voice) ?? nonEmptyString(defaults?.voice);
    if (voice !== null) resolved.voice = voice;
  }

  return resolved;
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

  const userText = lastUserText(context);
  const prompt = buildGenerationPrompt(agentDef.system_prompt, context);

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

  // The run's cancel signal is the only thing that stops a generation now: a
  // browser that went away no longer does, so the controller follows the run.
  const runSignal = container.eventManager[runId]?.signal;
  const onRunAbort = () => controller.abort();
  if (runSignal?.aborted) {
    controller.abort();
  } else {
    runSignal?.addEventListener('abort', onRunAbort, { once: true });
  }

  let outPath = '';
  /** The path we asked the route to write, before any rename. */
  let requestedOutPath = '';
  let vpath = '';

  try {
    // The loop created the run root in INITIALIZING; a sub-agent's first turn
    // may not have, and the file is written into it.
    await vfs.ensureRunRoot();

    const ext = KIND_EXT[kind];
    vpath = `artifacts/generated/${kind}-${Date.now()}.${ext}`;
    outPath = vfs.resolveVirtual(vpath);
    requestedOutPath = outPath;
    artifact.path = vpath;

    // `{ ...artifact }`: the event stream serialises at yield time, so the live
    // object would be seen with its later state (a STARTED event as `done`).
    emit(customEvent(agentDef.agentId, 'GENERATION_STARTED', { messageId, artifact: { ...artifact } }));

    // Explicit `references` (a parent agent naming the image to animate), then
    // image paths the task text names, then the turn's own attachments. A
    // sub-agent's `context.input` is the parent's input, so the explicit list
    // is whatever the parent tool call put there.
    const candidates = dedupeVpaths([
      ...(context.input.references ?? []),
      ...promptImagePaths(userText),
      ...(context.input.attachmentIds ?? []),
    ]);
    let references = await resolveReferences(vfs, candidates);
    if (kind === 'video') references = references.slice(0, 1);
    else if (kind === 'speech') references = [];

    // Earlier turns of the conversation: the images a generator wrote and the
    // images the user attached before this request. Speech has no use for them.
    const historyReferences = kind === 'image' || kind === 'video'
      ? await collectHistoryImages(vfs, context, references)
      : [];

    let audioReferences: string[] = [];
    if (kind === 'video') {
      const audioCandidates = dedupeVpaths([
        ...(context.input.audioReferences ?? []),
        ...(context.input.attachmentIds ?? []),
      ]);
      audioReferences = (await resolveAudioReferences(vfs, audioCandidates)).slice(0, 1);
    }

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
    if (audioReferences.length > 0) requestBody.audio_references = audioReferences;
    if (historyReferences.length > 0) requestBody.history_references = historyReferences;

    Object.assign(
      requestBody,
      resolveGenerationOptions(kind, context.input.generation, agentDef.generation),
    );

    const url = container.initConfig.llmApiUrl.replace(/\/$/, '') + '/generate/stream';

    // No Bun `timeout`: a video job may render for many minutes. Idle time
    // between frames is covered by the route's keep-alive comment frames.
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'text/event-stream',
        ...(container.initConfig.coreSecret ? coreHeaders(container.initConfig.coreSecret) : {}),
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
    let doneFrame: {
      path: string | null;
      paths: string[];
      mime: string | null;
      bytes: number | null;
    } | null = null;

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
          path: typeof frame.path === 'string' ? frame.path : null,
          paths: Array.isArray(frame.paths)
            ? frame.paths.filter((p): p is string => typeof p === 'string' && p.length > 0)
            : [],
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

        if (failure !== null || doneFrame !== null) break stream;
      }
    }

    // A final frame that arrived without its trailing blank line.
    const tail = buffer.trim();
    if (!runSignal?.aborted && failure === null && doneFrame === null && tail.startsWith('data: ')) {
      const data = tail.slice(6);
      if (data !== '[DONE]') handleFrame(data);
    }

    if (runSignal?.aborted) {
      throw new Error('Generation cancelled by the user');
    }
    if (failure !== null) {
      throw new Error(failure);
    }
    if (doneFrame === null) {
      throw new Error('Generation stream ended without a done frame');
    }

    // The route wrote the file; adopt the extension its mime implies when it
    // differs from the one we asked for (png asked, jpeg rendered).
    const done = doneFrame as {
      path: string | null;
      paths: string[];
      mime: string | null;
      bytes: number | null;
    };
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

    // One artifact per written output. The frame's `paths` wins; a single
    // output without `paths` keeps the old behaviour and stays at `out_path`.
    const directory = vpath.slice(0, vpath.lastIndexOf('/'));
    const absolutePaths = (done.paths.length > 0 ? done.paths : [requestedOutPath])
      .map((absolute) => (absolute === requestedOutPath ? outPath : absolute));
    const writtenVpaths = absolutePaths.map(
      (absolute) => `${directory}/${basename(absolute.replace(/\/+$/, ''))}`,
    );

    artifact.path = writtenVpaths[0] ?? vpath;
    artifact.mime = mime;
    artifact.bytes = done.bytes;
    artifact.status = 'done';
    artifact.error = null;

    const artifacts: GeneratedArtifact[] = [artifact];
    for (let i = 1; i < writtenVpaths.length; i++) {
      artifacts.push({
        ...artifact,
        id: randomUUIDv7(),
        path: writtenVpaths[i]!,
        bytes: null,
      });
    }

    emit(customEvent(agentDef.agentId, 'GENERATION_FINISHED', {
      messageId,
      // The first artifact stays at `artifact` so the web app is unchanged.
      artifact: { ...artifact },
      artifacts: artifacts.map((entry) => ({ ...entry })),
    }));

    const fallback = `Generated ${kind}: ${writtenVpaths.join(', ')}`;
    const assistantMessage = {
      role: 'assistant',
      content: fallback,
      artifacts,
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
    // The controller aborts for one reason only now, so an abort is a user
    // cancel and must be labelled as one, not as a transport-level failure.
    const message = runSignal?.aborted
      ? 'Generation cancelled by the user'
      : error instanceof Error ? error.message : String(error);

    artifact.status = 'error';
    artifact.error = message;
    artifact.path = vpath || artifact.path;

    console.error('[generation] runGeneration failed:', error);

    emit(customEvent(agentDef.agentId, 'GENERATION_FAILED', { messageId, artifact: { ...artifact } }));
    context.error = message;
    emit({ AgentId: agentDef.agentId, type: EventType.RUN_ERROR, message });
    transition(AgentState.FAILED);
  } finally {
    runSignal?.removeEventListener('abort', onRunAbort);
    if (!controller.signal.aborted) controller.abort();
  }
}
