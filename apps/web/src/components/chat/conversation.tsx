import { ChatCompletionMessageParam } from "@podlet/types";
import { createSignal, For, Show } from "solid-js";
import ChatBubble from "./chat-bubbles";
import ActivityPanel from "./ActivityPanel";
import { state, runId } from "../../stores/chat.store";
import { BASE_URL } from "../../utils/api/share.api";

export default function Conversation(props: { messages: ChatCompletionMessageParam[] }) {
  return (
    <div class="flex flex-col gap-4">
      <For each={props.messages}>
        {(message) => <ChatBubble message={message} />}
      </For>
      <GeneratedMedia />
      <SubagentBlocks />
      <ActivityPanel />
    </div>
  );
}

/**
 * Same download URL the file drawer uses: the gateway streams the bytes, so the
 * element can play/scroll them without the page holding a blob.
 */
function mediaUrl(path: string): string {
  const id = runId() ?? "";
  return `${BASE_URL}/api/file/download/${encodeURIComponent(id)}/${encodeURIComponent(path)}`;
}

/**
 * Files the agent produced during the run (providers generate them out-of-band,
 * so they never appear as message parts). Rendered under the transcript, above
 * the agent-activity panel.
 */
export function GeneratedMedia() {
  return (
    <Show when={state.media.length > 0}>
      <div class="flex flex-col gap-2">
        <For each={state.media}>
          {(item) => (
            <div class="rounded-lg border border-base-300 bg-base-200/40 p-2 flex flex-col gap-1">
              <Show when={item.mime.startsWith("image/")}>
                <img
                  src={mediaUrl(item.path)}
                  alt={item.path}
                  class="max-h-64 rounded object-contain self-start"
                  loading="lazy"
                />
              </Show>
              <Show when={item.mime.startsWith("audio/")}>
                <audio controls src={mediaUrl(item.path)} class="max-w-full" />
              </Show>
              <Show when={item.mime.startsWith("video/")}>
                <video controls src={mediaUrl(item.path)} class="max-h-64 max-w-full rounded" />
              </Show>
              <span class="text-[10px] font-mono text-base-content/40 truncate">{item.path}</span>
            </div>
          )}
        </For>
      </div>
    </Show>
  );
}

export function SubagentBlocks() {
  const subagentIds = () => Object.keys(state.subagents);

  return (
    <Show when={subagentIds().length > 0}>
      <For each={subagentIds()}>
        {(agentId) => {
          const msgs = () => state.subagents[agentId];
          const lastContent = () => {
            const last = msgs()[msgs().length - 1];
            if (!last) return '';
            return typeof last.content === 'string' ? last.content : '';
          };
          const [open, setOpen] = createSignal(false);

          return (
            <div class="chat chat-start mb-2 w-full">
              <div class="chat-header opacity-60 text-sm mb-1">
                <span class="badge badge-info badge-xs">{agentId}</span>
              </div>
              <div class="chat-bubble chat-bubble-neutral p-3 max-w-[90%] border border-info/20 bg-info/5">
                <button
                  class="text-xs text-info/70 hover:text-info cursor-pointer w-full text-left"
                  onClick={() => setOpen(o => !o)}
                >
                  {open() ? '▼ Hide output' : `▶ ${lastContent().slice(0, 80)}${lastContent().length > 80 ? '...' : ''}`}
                </button>
                <Show when={open()}>
                  <div class="mt-2 text-sm prose prose-sm prose-invert max-w-none">
                    <For each={msgs()}>
                      {(msg) => <p>{typeof msg.content === 'string' ? msg.content : ''}</p>}
                    </For>
                  </div>
                </Show>
              </div>
            </div>
          );
        }}
      </For>
    </Show>
  );
}