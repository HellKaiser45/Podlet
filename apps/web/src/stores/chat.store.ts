import { createStore, produce } from "solid-js/store";
import type { ChatCompletionMessageParam } from "@podlet/types";

import { api } from "../utils/api/share.api";
import { asJson, edenErrorText, failureOf } from "../utils/api/http";

import { createSignal } from "solid-js";
import { attachments, loadFileLimits } from "./attachements.store";
import { clearReferences, referencePaths } from "./artifacts.store";
import type { GeneratedArtifact, MessageWithArtifacts } from "../types/artifacts";
import { CANCELLED_ARTIFACT_ERROR } from "../types/artifacts";
import { selectedAgent } from "./chatInput.store";
import { clearOverrides, isOverridden, overrides } from "./generation.store";
import type { GenerationOverrides } from "../types/generation";
import { revalidate } from "@solidjs/router";

export const [runId, setRunId] = createSignal<string>();
export const [label, setLabel] = createSignal("");

export const [uploading, setUploading] = createSignal(false);

// The agent instance the user talks to directly. Every other instance is
// spawned as a tool by another instance. Set at the start of each turn.
export const [mainInstanceId, setMainInstanceId] = createSignal<string | null>(null);

export interface ToolCall {
  id: string;
  name: string;
  args?: string;
  result?: string;
  agentId: string;
}

// Reasoning text streamed while a reasoning model thinks. Kept beside the
// transcript so the Activity panel can show progress during the wait.
export interface ThinkingEntry {
  messageId: string;
  agentId: string;
  text: string;
  done: boolean;
}

export interface PendingApproval {
  tool_call: {
    id: string;
    type: string;
    function: { name: string; arguments: string; };
  };
  approval_status: { approval: string; feedback?: string; };
  description?: string;
}

export interface Conversation {
  status: 'idle' | 'running' | 'loading' | 'awaiting_approval';
  messages: ChatCompletionMessageParam[];
  tools: ToolCall[];
  subagents: Record<string, ChatCompletionMessageParam[]>;
  pendingApprovals: PendingApproval[];
}

interface ChatState {
  status: 'idle' | 'running' | 'loading' | 'awaiting_approval';
  messages: ChatCompletionMessageParam[];
  tools: ToolCall[];
  subagents: Record<string, ChatCompletionMessageParam[]>;
  thinking: ThinkingEntry[];
  // AgentId -> latest elapsedMs while the model is silent. Cleared when the
  // wait ends so the Activity panel's waiting line cannot linger.
  llmWaits: Record<string, number>;
  pendingApprovals: PendingApproval[];
  error?: string;
  [key: string]: unknown;
}

// ─── Environment & State ─────────────────────────────────────────────────────

// No upload size cap lives here: the gateway's /api/files/limits is the single
// source of truth and attachements.store holds the fetched copy.
export const [state, setState] = createStore<ChatState>({
  status: 'loading',
  messages: [],
  tools: [],
  subagents: {},
  thinking: [],
  llmWaits: {},
  pendingApprovals: [],
});

let _streamVersion = 0;
let _activeAbortController: AbortController | null = null;

// Object URLs minted for the attachments of the conversation on screen. They
// live as long as those messages do: history replays gateway paths, never
// object URLs, so replacing the conversation is the only thing that clears them.
const _objectUrls = new Set<string>();

function invalidateStream() {
  _streamVersion++;
  if (_activeAbortController) {
    _activeAbortController.abort();
    _activeAbortController = null;
  }
}

function isStreamAlive(version: number) {
  return version === _streamVersion;
}

interface LoadConversationOptions {
  /**
   * Set false to reload persisted history without re-attaching to the run. A
   * user stop needs this: the run is over and re-attaching would replay it.
   */
  attach?: boolean;
}

export async function loadConversation(opts: LoadConversationOptions = {}) {
  const id = runId()
  if (!id) throw new Error('runId not provided')
  const { data, error } = await api.history({ runid: id }).get()
  if (error) {
    setState({ status: 'idle' })
    throw error
  }
  if (data == null) {
    setState({ status: 'idle' })
    throw new Error(`Failed to load history for runId "${id}": API returned no data`)
  }
  setState({ messages: data, status: 'idle' })
  if (opts.attach === false) return
  // A refresh, or a switch back to a conversation, must land on the run the
  // gateway is still executing rather than on a transcript that stops moving.
  await attachToRun(id)
}

// Backoff schedule for reattaching after an unintentional stream drop.
const RECONNECT_DELAYS_MS = [1000, 2000, 5000, 5000, 5000];

// Snapshot of the turn-local slice of state taken before a turn renders, so a
// reconnect can roll back the partial render before the replay stream rebuilds
// it from TURN_STARTED. Without this a reconnect would append a second user and
// assistant bubble on top of the partial ones left by the dropped stream.
interface TurnBaseline {
  messages: number;
  tools: number;
  thinking: number;
  subagents: Record<string, number>;
  /** Preserved trailing assistant content, so a resumed turn does not duplicate. */
  lastAssistantContent?: string;
}

function captureTurnBaseline(): TurnBaseline {
  const subagents: Record<string, number> = {};
  for (const [agentId, list] of Object.entries(state.subagents)) {
    subagents[agentId] = list.length;
  }
  const last = state.messages[state.messages.length - 1];
  const lastAssistantContent = last?.role === 'assistant' && typeof last.content === 'string'
    ? last.content
    : undefined;
  return {
    messages: state.messages.length,
    tools: state.tools.length,
    thinking: state.thinking.length,
    subagents,
    lastAssistantContent,
  };
}

function restoreTurnBaseline(baseline: TurnBaseline) {
  setState(produce(conv => {
    if (conv.messages.length > baseline.messages) conv.messages.splice(baseline.messages);
    if (conv.tools.length > baseline.tools) conv.tools.splice(baseline.tools);
    if (conv.thinking.length > baseline.thinking) conv.thinking.splice(baseline.thinking);
    for (const agentId of Object.keys(conv.subagents)) {
      const keep = baseline.subagents[agentId];
      if (keep === undefined) {
        delete conv.subagents[agentId];
      } else if (conv.subagents[agentId].length > keep) {
        conv.subagents[agentId].splice(keep);
      }
    }
    if (baseline.lastAssistantContent !== undefined && conv.messages.length === baseline.messages) {
      const last = conv.messages[conv.messages.length - 1];
      if (last?.role === 'assistant') last.content = baseline.lastAssistantContent;
    }
  }));
  setState({ llmWaits: {} });
}

interface AttachToRunOptions {
  baseline?: TurnBaseline;
  /** Set on reconnect: keep this generation so a switch still invalidates it. */
  expectedVersion?: number;
  /** Reconnect attempts already spent; 0 for a fresh attach. */
  attempt?: number;
}

interface ReconnectContext {
  version: number;
  baseline: TurnBaseline;
  attempt: number;
}

function scheduleReconnect(id: string, ctx: ReconnectContext): boolean {
  const { version, baseline, attempt } = ctx;
  if (!isStreamAlive(version)) return false;

  if (attempt >= RECONNECT_DELAYS_MS.length) {
    setState({
      status: 'idle',
      error: 'Connection to agent lost. The agent may still be processing your request.',
    });
    return false;
  }

  const delay = RECONNECT_DELAYS_MS[attempt];
  setTimeout(() => {
    if (!isStreamAlive(version)) return;
    void attachToRun(id, { expectedVersion: version, baseline, attempt: attempt + 1 });
  }, delay);
  return true;
}

// A 404 means the run genuinely finished and was reaped: show what the gateway
// persisted and settle without a connection-lost banner.
async function loadPersistedMessages(id: string, version: number) {
  const { data, error } = await api.history({ runid: id }).get();
  if (!isStreamAlive(version)) return;
  if (error || data == null) {
    setState({ status: 'idle', error: undefined });
    return;
  }
  setState({ messages: data, status: 'idle', error: undefined });
}

/**
 * Follows a run the gateway is already executing. The browser is the side that
 * dropped the connection (refresh, conversation switch, a 409 on POST, or a
 * mid-stream drop), so the turn is replayed from its start and then followed
 * live. A 404 means nothing is in flight any more; any other failure retries
 * with backoff while the generation is still current.
 */
async function attachToRun(id: string, opts: AttachToRunOptions = {}) {
  const reconnecting = opts.expectedVersion !== undefined;
  let myVersion: number;
  if (reconnecting) {
    myVersion = opts.expectedVersion!;
    if (!isStreamAlive(myVersion)) return;
  } else {
    invalidateStream();
    myVersion = _streamVersion;
  }

  const baseline = opts.baseline ?? captureTurnBaseline();
  const attempt = opts.attempt ?? 0;
  const abortController = new AbortController();
  _activeAbortController = abortController;

  try {
    const { data, error } = await api.chat({ runid: id }).stream.get({
      fetch: { signal: abortController.signal },
    });

    if (!isStreamAlive(myVersion)) {
      if (_activeAbortController === abortController) _activeAbortController = null;
      return;
    }

    if (error) {
      if (_activeAbortController === abortController) _activeAbortController = null;
      if (failureOf(error)?.status === 404) {
        await loadPersistedMessages(id, myVersion);
        return;
      }
      scheduleReconnect(id, { version: myVersion, baseline, attempt });
      return;
    }

    setState({ status: 'running' });
    void consumeStream(asChunkStream(data), {
      myVersion,
      abortController,
      replay: true,
      baseline,
      reconnectAttempt: attempt,
      reconnectRunId: id,
    });
  } catch (err) {
    if (_activeAbortController === abortController) _activeAbortController = null;
    if (!isStreamAlive(myVersion) || abortController.signal.aborted) return;
    console.error('[chat.store] Replay attach failed:', err);
    scheduleReconnect(id, { version: myVersion, baseline, attempt });
  }
}

export function clearConversation() {
  invalidateStream();
  setState({
    status: 'loading',
    messages: [],
    tools: [],
    subagents: {},
    thinking: [],
    llmWaits: {},
    pendingApprovals: [],
    error: undefined,
  })
  // The messages holding these blobs are gone, so nothing is left displaying
  // them and the blobs themselves can be released.
  for (const url of _objectUrls) URL.revokeObjectURL(url);
  _objectUrls.clear();
}

// ─── Message Operations ──────────────────────────────────────────────────────
function addMessage(message: ChatCompletionMessageParam) {
  setState('messages', msgs => [...msgs, message]);
}

function updateLastMessageContent(chunk: string) {
  setState(produce(conv => {
    const lastIdx = conv.messages.length - 1;
    if (lastIdx >= 0) {
      const lastMsg = conv.messages[lastIdx];
      if (typeof lastMsg.content === 'string') {
        lastMsg.content += chunk;
      }
    }
  }));
}

// Routes one text delta to the message of the instance that produced it: the
// main assistant message for the instance the user talks to, a subagent
// transcript for anything else. Shared by both stream handlers so a HIL resume
// routes exactly like a fresh turn.
function routeTextDelta(delta: string, instanceId: string | undefined, mainInstanceIdForTurn: string) {
  if (instanceId === undefined || instanceId === mainInstanceIdForTurn) {
    updateLastMessageContent(delta);
    return;
  }

  setState(produce(conv => {
    if (!conv.subagents[instanceId]) {
      conv.subagents[instanceId] = [{ role: 'assistant', content: delta }];
    } else {
      const msgs = conv.subagents[instanceId];
      const last = msgs[msgs.length - 1];
      if (last?.role === 'assistant') {
        last.content = (last.content ?? '') + delta;
      } else {
        msgs.push({ role: 'assistant', content: delta });
      }
    }
  }));
}

// Reasoning arrives as START / CONTENT / END, keyed by messageId. Both stream
// handlers share this so a HIL resume shows exactly what a fresh turn shows.
function applyThinkingEvent(type: string, data: any) {
  const messageId: string | undefined = data?.messageId;
  if (!messageId) return;

  if (type === 'THINKING_TEXT_MESSAGE_START') {
    if (state.thinking.some(t => t.messageId === messageId)) return;
    setState('thinking', list => [
      ...list,
      { messageId, agentId: data.AgentId ?? '', text: '', done: false },
    ]);
    return;
  }

  const idx = state.thinking.findIndex(t => t.messageId === messageId);

  if (type === 'THINKING_TEXT_MESSAGE_CONTENT') {
    // A dropped START must not lose text: create the row on first delta.
    if (idx === -1) {
      setState('thinking', list => [
        ...list,
        { messageId, agentId: data.AgentId ?? '', text: data.delta ?? '', done: false },
      ]);
      return;
    }
    setState('thinking', idx, 'text', t => (t ?? '') + (data.delta ?? ''));
    return;
  }

  if (type === 'THINKING_TEXT_MESSAGE_END' && idx !== -1) {
    setState('thinking', idx, 'done', true);
  }
}

// A turn that ends mid-thought must not leave a row spinning forever.
function finishOpenThinking() {
  setState('thinking', entry => !entry.done, 'done', true);
}

// ─── Generated media (image / video / speech) ────────────────────────────────

// A generator turn produces a file, not text. The artifact belongs on the
// assistant message of the instance that made it: the main transcript, or a
// subagent transcript when the event comes from another instance.
type ArtifactHost = { subagentId: string | null };

function artifactHost(agentId: string | undefined, mainInstanceIdForTurn: string): ArtifactHost {
  if (agentId === undefined || agentId === mainInstanceIdForTurn) return { subagentId: null };
  return { subagentId: agentId };
}

function mutateArtifacts(
  host: ArtifactHost,
  mutate: (messages: MessageWithArtifacts[], ensureAssistant: () => MessageWithArtifacts) => void,
) {
  setState(produce(conv => {
    let messages: MessageWithArtifacts[];
    const subagentId = host.subagentId;
    if (subagentId === null) {
      messages = conv.messages as MessageWithArtifacts[];
    } else {
      if (!conv.subagents[subagentId]) conv.subagents[subagentId] = [];
      messages = conv.subagents[subagentId] as MessageWithArtifacts[];
    }

    // GENERATION_STARTED can arrive before any text, so the message may not
    // exist yet. Creating it here keeps the card inside a bubble, never loose.
    const ensureAssistant = () => {
      const last = messages[messages.length - 1];
      if (last && last.role === 'assistant') return last;
      const created = { role: 'assistant', content: '' } as MessageWithArtifacts;
      messages.push(created);
      return created;
    };

    mutate(messages, ensureAssistant);
  }));
}

// Assistant messages carry no gateway id, so the id stamped on the message at
// GENERATION_STARTED is the only handle on it; without it the last assistant
// message of the transcript is the target.
function findArtifactMessage(
  messages: MessageWithArtifacts[],
  messageId: string | undefined,
): MessageWithArtifacts | undefined {
  if (!messageId) return undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].generationMessageId === messageId) return messages[i];
  }
  return undefined;
}

function applyGenerationEvent(name: string, data: any, mainInstanceIdForTurn: string) {
  const host = artifactHost(data?.AgentId, mainInstanceIdForTurn);
  const messageId: string | undefined = data?.messageId;

  // Progress carries no artifact, only which one moved and how far.
  if (name === 'GENERATION_PROGRESS') {
    const artifactId: string | undefined = data?.artifactId;
    if (!artifactId) return;
    mutateArtifacts(host, (messages, ensureAssistant) => {
      const target = findArtifactMessage(messages, messageId) ?? ensureAssistant();
      const list = target.artifacts ?? (target.artifacts = []);
      const entry = list.find(a => a.id === artifactId);
      if (!entry) return;
      entry.stage = data.stage ?? entry.stage;
      entry.jobId = data.jobId ?? entry.jobId;
      entry.pct = typeof data.pct === 'number' ? data.pct : entry.pct ?? null;
    });
    return;
  }

  const artifact: GeneratedArtifact | undefined = data?.artifact;
  if (!artifact) return;

  mutateArtifacts(host, (messages, ensureAssistant) => {
    const target = findArtifactMessage(messages, messageId) ?? ensureAssistant();
    if (!target.generationMessageId && messageId) target.generationMessageId = messageId;
    const list = target.artifacts ?? (target.artifacts = []);
    const idx = list.findIndex(a => a.id === artifact.id);

    if (idx === -1) {
      list.push({ ...artifact });
      return;
    }

    // FINISHED / FAILED repeat the whole artifact, but a field the gateway left
    // out must not erase what an earlier event already told us.
    const current = list[idx];
    list[idx] = name === 'GENERATION_STARTED'
      ? { ...artifact }
      : {
        ...current,
        status: artifact.status,
        mime: artifact.mime ?? current.mime,
        bytes: artifact.bytes ?? current.bytes,
        error: artifact.error ?? current.error,
        path: artifact.path || current.path,
        stage: artifact.stage ?? current.stage,
        jobId: artifact.jobId ?? current.jobId,
      };
  });
}

/**
 * One CUSTOM event, shared by the turn and the resume loops so a continued run
 * renders exactly what a fresh one renders.
 */
function applyCustomEvent(data: any, mainInstanceIdForTurn: string) {
  switch (data?.name) {
    case 'AWAITING_APPROVAL': {
      if (data.data?.pending_approvals) {
        setState({
          status: 'awaiting_approval',
          pendingApprovals: data.data.pending_approvals,
        });
      }
      return;
    }
    case 'LLM_WAITING': {
      const agentId: string | undefined = data.AgentId;
      if (!agentId) return;
      if (data.data?.waiting) {
        setState('llmWaits', agentId, data.data.elapsedMs);
      } else {
        setState(produce(conv => { delete conv.llmWaits[agentId]; }));
      }
      return;
    }
    case 'GENERATION_STARTED':
    case 'GENERATION_PROGRESS':
    case 'GENERATION_FINISHED':
    case 'GENERATION_FAILED':
      applyGenerationEvent(data.name, data, mainInstanceIdForTurn);
      return;
    default:
      return;
  }
}

// Only an explicit stop settles pending artifacts: a conversation switch leaves
// them pending, because that stream was abandoned without telling the gateway.
function markPendingArtifactsCancelled() {
  const patch = (messages: MessageWithArtifacts[]) => {
    for (const message of messages) {
      for (const artifact of message.artifacts ?? []) {
        if (artifact.status === 'pending') {
          artifact.status = 'error';
          artifact.error = CANCELLED_ARTIFACT_ERROR;
        }
      }
    }
  };

  setState(produce(conv => {
    patch(conv.messages as MessageWithArtifacts[]);
    for (const subagentId of Object.keys(conv.subagents)) {
      patch(conv.subagents[subagentId] as MessageWithArtifacts[]);
    }
  }));
}

/** A file the gateway accepted on /file/upload; only its id is ever read. */
interface UploadedFile {
  id: string;
}

// The success body is the accepted-file list; an over-size rejection arrives as
// a plain `{ error }` object on the same channel, so the shape is checked here
// before any field of it is read.
function isUploadResult(value: unknown): value is UploadedFile[] {
  return Array.isArray(value) && value.every(entry => typeof asJson(entry)?.id === "string");
}

function buildMessageWithAttachments(textMessage: string): ChatCompletionMessageParam {
  const fileAttachments = attachments();
  if (fileAttachments.length === 0) {
    return { role: 'user', content: textMessage };
  }

  const parts: any[] = [{ type: 'text', text: textMessage }];
  for (const att of fileAttachments) {
    if (!(att.file instanceof File)) continue;
    // Object URLs are display-only: the gateway re-reads the bytes from the
    // upload, these parts just let the bubble render the file inline.
    const url = URL.createObjectURL(att.file);
    _objectUrls.add(url);
    if (att.file.type.startsWith('image/')) {
      parts.push({ type: 'image_url', image_url: { url } });
    } else if (att.file.type.startsWith('audio/')) {
      parts.push({ type: 'audio_url', audio_url: { url } });
    } else if (att.file.type.startsWith('video/')) {
      parts.push({ type: 'video_url', video_url: { url } });
    }
  }

  return { role: 'user', content: parts } as ChatCompletionMessageParam;
}


// Reloads persisted history without re-attaching to the run. A user stop has
// ended the run on the gateway, so replaying its stream would re-animate what
// the user just stopped. A history failure must not surface as an unhandled
// rejection from the Stop button handler.
async function reloadHistoryAfterStop() {
  try {
    await loadConversation({ attach: false })
  } catch (err) {
    console.error('[chat.store] Failed to reload history after stop:', err)
  }
}

/**
 * A stop must reach the gateway, not just this tab: closing the stream only
 * detaches. The cancel call deliberately carries no AbortSignal — the abort
 * above kills the stream, and the cancel request has to survive that.
 *
 * The cancel response is awaited and branched on before anything is settled:
 * a stop is final, so nothing here may ever re-attach to the run.
 */
export async function stopStream() {
  const id = runId()

  // Defeat any in-flight stream and any scheduled auto-reconnect from it: the
  // bumped generation makes a pending retry timer a no-op.
  invalidateStream()

  if (!id) {
    markPendingArtifactsCancelled()
    setState({ status: 'idle', error: undefined })
    return
  }

  // Left untouched while the cancel is in flight: the run may still be live, so
  // the UI keeps its running/pending affordance (composer disabled) until the
  // gateway answers. It is settled only once the outcome is known.
  let data: unknown = undefined
  let error: unknown = undefined
  try {
    ({ data, error } = await api.chat({ runid: id }).cancel.post())
  } catch (err) {
    // The request itself never reached the gateway (network down). Do not
    // pretend the run stopped.
    console.error('[chat.store] Cancel request failed:', err)
    markPendingArtifactsCancelled()
    setState({
      status: 'idle',
      error: 'Could not reach the server to stop the run. The agent may still be running.',
    })
    return
  }

  const failure = failureOf(error)

  // 404: the run already settled or was reaped. Treat it as gone — show the
  // persisted history and settle idle with no error banner.
  if (failure?.status === 404) {
    markPendingArtifactsCancelled()
    setState({ status: 'idle', error: undefined })
    await reloadHistoryAfterStop()
    return
  }

  // Any other failure on the cancel request is unconfirmed too: surface it.
  // Eden turns a rejected fetch (network down) into an error with status 503,
  // which is distinct from an HTTP error carrying a gateway response body.
  if (failure) {
    console.error('[chat.store] Cancel failed:', error)
    markPendingArtifactsCancelled()
    const transport = failure.status === 0 || failure.status === 503
    setState({
      status: 'idle',
      error: transport
        ? 'Could not reach the server to stop the run. The agent may still be running.'
        : 'Could not confirm the stop with the server. The agent may still be running.',
    })
    return
  }

  const result = asJson(data)
  const status = result?.status
  const terminal = status === 'cancelled' || status === 'finished' || status === 'error'

  markPendingArtifactsCancelled()
  setState({ status: 'idle', error: undefined })

  if (!terminal) {
    // A 2xx without a terminal status is outside the contract. Never re-attach
    // on a user stop, but be honest that the stop was not confirmed.
    setState({ error: 'Stop was not confirmed by the server. The agent may still be running.' })
    return
  }

  // The run is over server-side (forced or not). A forced cancel cut the turn
  // short: the persisted history holds the partial turn, which is exactly what
  // should be shown — no fabricated completion and no dangling empty bubble.
  await reloadHistoryAfterStop()
}

/**
 * Reads the active agent's per-message overrides and builds the wire
 * `generation` object, keeping only valid fields: `seconds`/`count` must be
 * finite integers >= 1, strings are trimmed and dropped when empty. Returns
 * null when nothing valid remains so the POST body is left unchanged.
 */
function buildGenerationOverrides(): GenerationOverrides | null {
  const raw = overrides();
  const gen: GenerationOverrides = {};

  if (isOverridden("seconds")) {
    const n = Number(raw.seconds);
    if (Number.isInteger(n) && n >= 1) gen.seconds = n;
  }
  if (isOverridden("count")) {
    const n = Number(raw.count);
    if (Number.isInteger(n) && n >= 1) gen.count = n;
  }
  if (isOverridden("size")) {
    const s = raw.size?.trim();
    if (s) gen.size = s;
  }
  if (isOverridden("voice")) {
    const s = raw.voice?.trim();
    if (s) gen.voice = s;
  }

  return Object.keys(gen).length > 0 ? gen : null;
}

// ─── Stream consumption ──────────────────────────────────────────────────────

/**
 * One AG-UI event off the chat stream. Only the fields the loop below reads are
 * declared; every branch reads at most one of them.
 */
interface StreamEvent {
  type: string;
  AgentId: string;
  toolCallId: string;
  toolCallName: string;
  delta?: string;
  content?: string;
  message?: string;
  /** CUSTOM events carry their own name and payload. */
  name?: string;
  data?: any;
}

interface StreamChunk {
  data?: StreamEvent;
}

// Eden types an SSE route's payload as the raw output of its handler, not as
// the iterable of frames it really is; this is where that gap is closed.
function asChunkStream(value: unknown): AsyncIterable<StreamChunk> {
  return value as AsyncIterable<StreamChunk>;
}

interface ConsumeStreamOptions {
  myVersion: number;
  abortController: AbortController;
  /** Known up front on the POST path; a replayed run learns it from TURN_STARTED. */
  mainInstanceIdForTurn?: string;
  /**
   * True for a stream that carries a turn this tab did not start, so the state
   * the POST path builds up front (user message, main instance, assistant
   * bubble) has to be rebuilt from the stream's own TURN_STARTED.
   */
  replay?: boolean;
  /** State snapshot from before the turn rendered; used to reset on replay. */
  baseline?: TurnBaseline;
  /** Reconnect attempts already spent for this turn (0 on the first stream). */
  reconnectAttempt?: number;
  /** Run to reattach to if this stream drops unintentionally. */
  reconnectRunId?: string;
}

/**
 * The single consumer of a chat event stream, shared by a fresh turn, a HIL
 * resume and a replay. In `replay` mode the stream carries a turn this tab did
 * not start, so the user message, the main instance id and the assistant bubble
 * are rebuilt from its TURN_STARTED event; on the POST paths the caller has
 * already built them and TURN_STARTED is ignored.
 */
async function consumeStream(data: AsyncIterable<StreamChunk>, opts: ConsumeStreamOptions) {
  const { myVersion, abortController, replay } = opts;
  const baseline = opts.baseline ?? captureTurnBaseline();
  const reconnectAttempt = opts.reconnectAttempt ?? 0;
  const reconnectRunId = opts.reconnectRunId;
  let mainInstanceIdForTurn = opts.mainInstanceIdForTurn ?? '';
  let turnRendered = replay !== true;
  let warnedMissingInstanceId = false;
  let willReconnect = false;

  try {
    loop: for await (const chunk of data) {
      if (!isStreamAlive(myVersion)) break;

      if (!chunk.data) { console.log('No data chunk: \n', chunk); continue; }
      const event = chunk.data;
      switch (event.type) {
        case "TEXT_MESSAGE_CHUNK": {
          if (!event.delta) break;
          const instanceId: string | undefined = event.AgentId;

          // A malformed event must not crash or silently misroute the UI.
          if (instanceId === undefined && !warnedMissingInstanceId) {
            warnedMissingInstanceId = true;
            console.warn('[chat.store] TEXT_MESSAGE_CHUNK without AgentId; routing delta to the main message');
          }

          routeTextDelta(event.delta, instanceId, mainInstanceIdForTurn);
          break;
        }
        case "TOOL_CALL_START": {
          setState('tools', tools => {
            return [...tools, { id: event.toolCallId, name: event.toolCallName, args: '', agentId: event.AgentId }];
          });
          break;
        }
        case "TOOL_CALL_ARGS":
          setState('tools', t => t.id === event.toolCallId, 'args',
            (a) => (a ?? '') + (event.delta ?? ''));
          break;
        case "THINKING_TEXT_MESSAGE_START":
        case "THINKING_TEXT_MESSAGE_CONTENT":
        case "THINKING_TEXT_MESSAGE_END":
          applyThinkingEvent(event.type, event);
          break;
        case "TOOL_CALL_END":
          break;
        case "TOOL_CALL_RESULT":
          setState('tools', t => t.id === event.toolCallId, 'result',
            event.content);
          break;
        case "CUSTOM": {
          if (event.name === 'RUN_CANCELLED') {
            // A user stop is not a failure: the gateway persists the partial
            // turn, so the stream simply ends here and the finally block
            // settles the status like any other normal end.
            setState({ status: 'idle' });
            break loop;
          }
          // TURN_STARTED is ignored on the POST path, which already added these
          // messages before the stream began; only a replay rebuilds them.
          if (event.name === 'TURN_STARTED' && replay && !turnRendered) {
            turnRendered = true;
            // A reconnect replays the whole turn: roll back the partial render
            // left by the dropped stream so the replay rebuilds it once.
            restoreTurnBaseline(baseline);
            const turn = event.data ?? {};
            const agentId: string | undefined = typeof turn.agentId === 'string'
              ? turn.agentId
              : event.AgentId;
            // The gateway pushes the whole user message object, not a string.
            // An approval-resume POST carries an empty content and must not
            // create an empty bubble; and a suspended turn is already persisted
            // in history, which loadConversation just loaded, so history ends
            // with that user message and adding it again would duplicate it.
            const content = turn.message?.content;
            const hasContent = (typeof content === 'string' && content.length > 0)
              || (Array.isArray(content) && content.length > 0);
            const lastMessage = state.messages[state.messages.length - 1];
            if (hasContent && lastMessage?.role !== 'user') {
              addMessage({ role: 'user', content });
            }
            if (agentId) {
              mainInstanceIdForTurn = agentId;
              setMainInstanceId(agentId);
            }
            // Exactly one assistant message, because every later delta appends
            // to the last message in the transcript. Reuse a trailing assistant
            // bubble (a resumed turn continuing the same one) instead of adding
            // a duplicate.
            const lastAfterUser = state.messages[state.messages.length - 1];
            if (lastAfterUser?.role !== 'assistant') {
              addMessage({ role: 'assistant', content: '' });
            }
          }
          applyCustomEvent(event, mainInstanceIdForTurn);
          break;
        }
        case "RUN_ERROR": {
          const errMsg = event.message || 'An error occurred during the agent run';
          setState({ error: errMsg });
          break;
        }
        default:
          break;
      }
    }
  } catch (err) {
    if (abortController.signal.aborted) {
      console.log('[chat.store] Stream aborted due to conversation switch');
    } else {
      console.error('[chat.store] Stream error:', err);
      if (isStreamAlive(myVersion) && reconnectRunId) {
        willReconnect = scheduleReconnect(reconnectRunId, {
          version: myVersion,
          baseline,
          attempt: reconnectAttempt,
        });
      }
    }
  } finally {
    // Only the handler that still owns the slot may clear it: a newer stream may
    // already have replaced this controller.
    if (_activeAbortController === abortController) {
      _activeAbortController = null;
    }
    finishOpenThinking();
    setState({ llmWaits: {} });
    // While a reconnect is pending the status stays running; once the consumer
    // has given up (retries exhausted or a terminal error) it must never stay
    // stuck on 'running'.
    if (!willReconnect && isStreamAlive(myVersion) && state.status !== 'awaiting_approval') {
      setState({ status: 'idle' });
    }
  }
}

export function callstreamandhandleevents(message: string) {
  setState({ status: 'running' })

  const id = runId()
  if (!id) throw new Error('runId not provided')

  const agent = selectedAgent()
  if (!agent) throw new Error('agent not selected')

  // A new user message starts a new turn: activity collected during the
  // previous turn must not leak into this one.
  setState({
    tools: [],
    subagents: {},
    thinking: [],
    llmWaits: {},
    error: undefined,
  })
  setMainInstanceId(agent)

  // Captured before the request so routing never depends on stream order.
  const mainInstanceIdForTurn = agent;

  // Snapshot before this turn renders, so a reconnect can roll back its partial
  // render and replay it once.
  const turnBaseline = captureTurnBaseline();

  // Build rich message with image blocks (object URLs) for immediate display
  const messagetosend = buildMessageWithAttachments(message);
  addMessage(messagetosend)

  const fileAttachments = attachments();

  // Upload files to backend (backend reconstructs base64 for the LLM).
  // Limits come from the gateway (/api/files/limits) and are loaded through
  // attachements.store, which already validated these files against them when
  // they were attached. Awaiting the same fetch keeps this path gated on those
  // limits instead of re-validating against a private cap of its own.
  // Nothing to upload: no /file/upload round trip, the POST goes straight out
  // with an empty attachmentIds list. Resolving `[]` keeps the two paths one.
  setUploading(true);
  const uploadPromise: Promise<UploadedFile[] | null> = fileAttachments.length === 0
    ? Promise.resolve([])
    : loadFileLimits()
      .then(() => api.file.upload.post({
        runId: id,
        files: fileAttachments.map(a => a.file)
      }))
      .then(({ data, error }) => {
        // An over-size rejection is a plain { error } body, so it arrives here
        // as data rather than as an Eden error; narrow before reading the list.
        const failure = failureOf(error);
        if (failure || !isUploadResult(data)) {
          console.error('Upload failed', error ?? data);
          setState({
            status: 'idle',
            error: 'File upload failed: ' + edenErrorText(failure ? failure.value : data, 'Unknown error'),
            messages: state.messages.slice(0, -1),
          });
          return null;
        }
        return data;
      });

  uploadPromise
    .then((uploadData) => {
      setUploading(false);
      if (uploadData === null) return;

      // Register this stream and create abort controller
      invalidateStream();
      const myVersion = _streamVersion;
      const abortController = new AbortController();
      _activeAbortController = abortController;

      const referencesForTurn = referencePaths();
      clearReferences();

      // Per-message generation overrides are read once and consumed below.
      const generation = buildGenerationOverrides();

      const postPromise = api.chat.post({
        message: { role: 'user', content: message || '(attached files)' },
        runId: id,
        threadId: id,
        agentId: agent,
        attachmentIds: uploadData.map((file) => file.id),
        references: referencesForTurn.length > 0 ? referencesForTurn : undefined,
        ...(generation ? { generation } : {}),
      }, { fetch: { signal: abortController.signal } });

      // One-message only: drop the overrides for this agent as soon as the
      // request is issued, alongside clearReferences().
      clearOverrides();

      postPromise.then(({ data, error }) => {
        if (error) {
          if (_activeAbortController === abortController) {
            _activeAbortController = null;
          }

          // 409: the gateway is already running this runId (a retry after a
          // dropped connection, most often). Drop the message this POST added
          // optimistically — the run's own TURN_STARTED restores it — and
          // follow the run that is already in flight instead of erroring.
          if (failureOf(error)?.status === 409) {
            setState({ status: 'running', messages: state.messages.slice(0, -1) });
            void attachToRun(id);
            return;
          }

          console.error('Chat post failed', error);
          setState({ status: 'idle' });
          return;
        }

        addMessage({ role: 'assistant', content: '' })

        // The label is the gateway's job now: it is set once, at creation, so a
        // manual rename is never overwritten by a later turn.
        revalidate('runIds');

        void consumeStream(asChunkStream(data), {
          myVersion,
          abortController,
          mainInstanceIdForTurn,
          baseline: turnBaseline,
          reconnectAttempt: 0,
          reconnectRunId: id,
        });
      })
      .catch((err) => {
        // A transport rejection on the POST: there is no response body to read,
        // so the generic connection error is the only honest signal.
        console.error('[chat.store] Chat post failed', err);
        if (_activeAbortController === abortController) {
          _activeAbortController = null;
        }
        if (isStreamAlive(myVersion)) {
          setState({
            status: 'idle',
            error: 'Connection to agent lost. The agent may still be processing your request.',
          });
        }
      });
    })
    .catch((err) => {
      // Either the limits fetch or the upload itself failed; neither is
      // recoverable here, so surface it and drop the optimistic message.
      setUploading(false);
      setState({
        status: 'idle',
        error: 'File upload failed: ' + (err instanceof Error ? err.message : String(err)),
        messages: state.messages.slice(0, -1),
      });
    });
}

export function resumeWithDecision(decisions: Record<string, { approved: boolean; feedback?: string }>) {
  setState({ status: 'running' });

  const id = runId();
  if (!id) throw new Error('runId not provided');

  const agent = selectedAgent();
  if (!agent) throw new Error('agent not selected');

  // The resume continues the same turn. tools / subagents / error are NOT
  // reset: rows collected before the approval must survive the continuation.
  setMainInstanceId(agent);
  const mainInstanceIdForTurn = agent;

  const turnBaseline = captureTurnBaseline();

  setState({ pendingApprovals: [] });

  invalidateStream();
  const myVersion = _streamVersion;
  const abortController = new AbortController();
  _activeAbortController = abortController;

  api.chat.post({
    message: { role: "user", content: "" },
    runId: id,
    threadId: id,
    agentId: agent,
    decision: decisions,
  }, { fetch: { signal: abortController.signal } })
    .then(({ data, error }) => {
      if (error) {
        console.error('Resume failed', error);
        setState({ status: 'idle' });
        // Only clear the slot if it still holds this handler's controller: a
        // newer stream may already own it.
        if (_activeAbortController === abortController) {
          _activeAbortController = null;
        }
        return;
      }

      // A resumed run continues the same turn and must not relabel it.
      void consumeStream(asChunkStream(data), {
        myVersion,
        abortController,
        mainInstanceIdForTurn,
        baseline: turnBaseline,
        reconnectAttempt: 0,
        reconnectRunId: id,
      });
    })
    .catch((err) => {
      // A transport rejection on the POST: there is no response body to read,
      // so the generic connection error is the only honest signal.
      console.error('[chat.store] Resume post failed', err);
      if (_activeAbortController === abortController) {
        _activeAbortController = null;
      }
      if (isStreamAlive(myVersion)) {
        setState({
          status: 'idle',
          error: 'Connection to agent lost. The agent may still be processing your request.',
        });
      }
    });
}
