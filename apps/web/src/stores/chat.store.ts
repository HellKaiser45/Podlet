import { createStore, produce } from "solid-js/store";
import type { ChatCompletionMessageParam } from "@podlet/types";

import { api } from "../utils/api/share.api";

import { createSignal } from "solid-js";
import { attachments, loadFileLimits } from "./attachements.store";
import { selectedAgent } from "./chatInput.store";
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

export interface ChatState {
  status: 'idle' | 'running' | 'loading' | 'awaiting_approval';
  messages: ChatCompletionMessageParam[];
  tools: ToolCall[];
  subagents: Record<string, ChatCompletionMessageParam[]>;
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
  pendingApprovals: [],
});

let _streamVersion = 0;
let _activeAbortController: AbortController | null = null;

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

export async function loadConversation() {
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
}

export function clearConversation() {
  invalidateStream();
  setState({
    status: 'loading',
    messages: [],
    tools: [],
    subagents: {},
    pendingApprovals: [],
    error: undefined,
  })
}

// ─── Message Operations ──────────────────────────────────────────────────────
export function addMessage(message: ChatCompletionMessageParam) {
  setState('messages', msgs => [...msgs, message]);
}

export function updateLastMessageContent(chunk: string) {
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

function buildMessageWithAttachments(textMessage: string): ChatCompletionMessageParam {
  const fileAttachments = attachments();
  if (fileAttachments.length === 0) {
    return { role: 'user', content: textMessage };
  }

  const parts: any[] = [{ type: 'text', text: textMessage }];
  for (const att of fileAttachments) {
    if (att.file.type.startsWith('image/') && att.file instanceof File) {
      parts.push({
        type: 'image_url',
        image_url: { url: URL.createObjectURL(att.file) },
      });
    }
  }

  return { role: 'user', content: parts };
}

export function stopStream() {
  invalidateStream();
  setState({ status: 'idle' });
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
    error: undefined,
  })
  setMainInstanceId(agent)

  // Captured before the request so routing never depends on stream order.
  const mainInstanceIdForTurn = agent;

  // Build rich message with image blocks (object URLs) for immediate display
  const messagetosend = buildMessageWithAttachments(message);
  addMessage(messagetosend)

  const fileAttachments = attachments();

  // Upload files to backend (backend reconstructs base64 for the LLM).
  // Limits come from the gateway (/api/files/limits) and are loaded through
  // attachements.store, which already validated these files against them when
  // they were attached. Awaiting the same fetch keeps this path gated on those
  // limits instead of re-validating against a private cap of its own.
  setUploading(true);
  loadFileLimits()
    .then(() => api.file.upload.post({
      runId: id,
      files: fileAttachments.map(a => a.file)
    }))
    .then(({ data: uploadData, error: uploadError }) => {
      setUploading(false);
      if (uploadError) {
        console.error('Upload failed', uploadError);
        setState({
          status: 'idle',
          error: 'File upload failed: ' + (uploadError.message || 'Unknown error'),
          messages: state.messages.slice(0, -1),
        });
        return;
      }

      // Register this stream and create abort controller
      invalidateStream();
      const myVersion = _streamVersion;
      const abortController = new AbortController();
      _activeAbortController = abortController;

      api.chat.post({
        message: { role: 'user', content: message || '(attached files)' },
        runId: id,
        threadId: 'frontend-dev-1',
        agentId: agent,
        attachmentIds: uploadData.map((file) => file.id)
      }, { fetch: { signal: abortController.signal } }).then(({ data, error }: { data: any; error: any }) => {
        if (error) {
          console.error('Chat post failed', error);
          setState({ status: 'idle' });
          if (_activeAbortController === abortController) {
            _activeAbortController = null;
          }
          return;
        }

        addMessage({ role: 'assistant', content: '' })

        let warnedMissingInstanceId = false;

        (async () => {
          try {
            for await (const chunk of data) {
              if (!isStreamAlive(myVersion)) break;

              if (!chunk.data) { console.log('No data chunk: \n', chunk); continue; }
              switch (chunk.data.type) {
                case "TEXT_MESSAGE_CHUNK": {
                  if (!chunk.data.delta) break;
                  const instanceId: string | undefined = chunk.data.AgentId;

                  // A malformed event must not crash or silently misroute the UI.
                  if (instanceId === undefined && !warnedMissingInstanceId) {
                    warnedMissingInstanceId = true;
                    console.warn('[chat.store] TEXT_MESSAGE_CHUNK without AgentId; routing delta to the main message');
                  }

                  routeTextDelta(chunk.data.delta, instanceId, mainInstanceIdForTurn);
                  break;
                }
                case "TOOL_CALL_START": {
                  setState('tools', tools => {
                    return [...tools, { id: chunk.data.toolCallId, name: chunk.data.toolCallName, args: '', agentId: chunk.data.AgentId }];
                  });
                  break;
                }
                case "TOOL_CALL_ARGS":
                  setState('tools', t => t.id === chunk.data.toolCallId, 'args',
                    (a) => (a ?? '') + (chunk.data.delta ?? ''));
                  break;
                case "TOOL_CALL_END":
                  break;
                case "TOOL_CALL_RESULT":
                  setState('tools', t => t.id === chunk.data.toolCallId, 'result',
                    chunk.data.content);
                  break;
                case "CUSTOM": {
                  if (chunk.data.name === "AWAITING_APPROVAL" && chunk.data.data?.pending_approvals) {
                    setState({
                      status: 'awaiting_approval',
                      pendingApprovals: chunk.data.data.pending_approvals
                    });
                  }
                  break;
                }
                case "RUN_ERROR": {
                  const errMsg = chunk.data.message || 'An error occurred during the agent run';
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
              if (isStreamAlive(myVersion)) {
                setState({
                  error: 'Connection to agent lost. The agent may still be processing your request.',
                });
              }
            }
          } finally {
            if (_activeAbortController === abortController) {
              _activeAbortController = null;
            }
            if (isStreamAlive(myVersion) && state.status !== 'awaiting_approval' && !state.error) {
              setState({ status: 'idle' });
            }
            revalidate('runIds');
            if (isStreamAlive(myVersion)) {
              const firstMsg = messagetosend;
              const previewText = typeof firstMsg.content === 'string'
                ? firstMsg.content.slice(0, 100)
                : '';
              if (previewText) {
                api.history.label({ runid: id }).patch({ label: previewText }).catch(() => {});
              }
            }
          }
        })();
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

  setState({ pendingApprovals: [] });

  invalidateStream();
  const myVersion = _streamVersion;
  const abortController = new AbortController();
  _activeAbortController = abortController;

  api.chat.post({
    message: { role: "user", content: "" },
    runId: id,
    threadId: 'frontend-dev-1',
    agentId: agent,
    decision: decisions,
  }, { fetch: { signal: abortController.signal } }).then(({ data, error }: { data: any; error: any }) => {
    if (error) {
      console.error('Resume failed', error);
      setState({ status: 'idle' });
      _activeAbortController = null;
      return;
    }

    let warnedMissingInstanceId = false;

    (async () => {
      try {
        for await (const chunk of data) {
          if (!isStreamAlive(myVersion)) break;
          if (!chunk.data) continue;
          switch (chunk.data.type) {
            case "TEXT_MESSAGE_CHUNK": {
              if (!chunk.data.delta) break;
              const instanceId: string | undefined = chunk.data.AgentId;

              // A malformed event must not crash or silently misroute the UI.
              if (instanceId === undefined && !warnedMissingInstanceId) {
                warnedMissingInstanceId = true;
                console.warn('[chat.store] TEXT_MESSAGE_CHUNK without AgentId; routing delta to the main message');
              }

              routeTextDelta(chunk.data.delta, instanceId, mainInstanceIdForTurn);
              break;
            }
            case "TOOL_CALL_START": {
              setState('tools', tools => {
                return [...tools, { id: chunk.data.toolCallId, name: chunk.data.toolCallName, args: '', agentId: chunk.data.AgentId }];
              });
              break;
            }
            case "TOOL_CALL_ARGS":
              setState('tools', t => t.id === chunk.data.toolCallId, 'args', (a) => (a ?? '') + (chunk.data.delta ?? ''));
              break;
            case "TOOL_CALL_END":
              break;
            case "TOOL_CALL_RESULT":
              setState('tools', t => t.id === chunk.data.toolCallId, 'result', chunk.data.content);
              break;
            case "CUSTOM": {
              if (chunk.data.name === "AWAITING_APPROVAL" && chunk.data.data?.pending_approvals) {
                setState({
                  status: 'awaiting_approval',
                  pendingApprovals: chunk.data.data.pending_approvals
                });
              }
              break;
            }
            case "RUN_ERROR": {
              const errMsg = chunk.data.message || 'An error occurred during the agent run';
              setState({ error: errMsg });
              break;
            }
            default:
              break;
          }
        }
      } catch (err) {
        if (abortController.signal.aborted) {
          console.log('[chat.store] Resume stream aborted due to conversation switch');
        } else {
          console.error('[chat.store] Resume stream error:', err);
          if (isStreamAlive(myVersion)) {
            setState({
              error: 'Connection to agent lost. The agent may still be processing your request.',
            });
          }
        }
      } finally {
        if (_activeAbortController === abortController) {
          _activeAbortController = null;
        }
        if (isStreamAlive(myVersion) && state.status !== 'awaiting_approval' && !state.error) {
          setState({ status: 'idle' });
        }
        revalidate('runIds');
      }
    })();
  });
}
