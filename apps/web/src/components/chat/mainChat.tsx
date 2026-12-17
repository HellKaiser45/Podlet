import { useParams } from "@solidjs/router";
import { clearConversation, loadConversation, setRunId, setState, state } from "../../stores/chat.store";
import ChatInputs from "./chatBox/chatInputs";
import Conversation from "./conversation";
import { createEffect, Show } from "solid-js";
import IconWrapper from "../ui/iconWrapper";
import MiniPodletIcon from "../ui/icons/miniPodlet";
import ApprovalPanel from "./ApprovalPanel";

/** Chat loading skeleton: bubble-shaped blocks matching the final geometry. */
function ChatSkeleton() {
  return (
    <div
      class="flex-1 flex flex-col gap-4 p-4 animate-pulse"
      aria-busy="true"
      aria-label="Loading conversation"
    >
      <div class="w-full max-w-3xl mx-auto flex flex-col gap-4">
        <div class="flex flex-col gap-2 items-start">
          <div class="h-3 w-24 bg-base-300/60 rounded" />
          <div class="rounded-lg bg-base-300/60 p-4 w-[70%] space-y-2">
            <div class="h-3 bg-base-300 rounded w-[85%]" />
            <div class="h-3 bg-base-300 rounded w-[60%]" />
          </div>
        </div>
        <div class="flex justify-end">
          <div class="rounded-lg bg-base-300/60 p-4 w-[50%] space-y-2">
            <div class="h-3 bg-base-200 rounded w-[90%]" />
            <div class="h-3 bg-base-200 rounded w-[50%]" />
          </div>
        </div>
        <div class="flex flex-col gap-2 items-start">
          <div class="h-3 w-24 bg-base-300/60 rounded" />
          <div class="rounded-lg bg-base-300/60 p-4 w-[65%] space-y-2">
            <div class="h-3 bg-base-300 rounded w-[80%]" />
            <div class="h-3 bg-base-300 rounded w-[45%]" />
          </div>
        </div>
      </div>
    </div>
  );
}



export default function Chat() {
  const params = useParams();
  let scrollRef: HTMLDivElement | undefined;

  createEffect(async () => {
    const currentId = params.runid;
    if (currentId) {
      clearConversation();
      setRunId(currentId);
      await loadConversation();
    }
  });

  createEffect(() => {
    const msgs = state.messages;
    const len = msgs.length;
    if (len === 0 || !scrollRef) return;

    // Reading the streaming content is the point: it subscribes this effect to
    // every text delta, so the chat follows a reply while it arrives instead of
    // only when a message is appended.
    void msgs[len - 1].content;

    setTimeout(() => {
      scrollRef!.scrollTop = scrollRef!.scrollHeight;
    }, 0);
  });

  return (
    <div class="flex-1 flex flex-col min-h-0 w-full bg-base-100 relative overflow-hidden">
      <h1 class="sr-only">Chat</h1>
      <Show when={state.status !== 'loading'} fallback={<ChatSkeleton />}>

        <Show when={state.messages.length === 0}>
          <div class="flex-1 flex flex-col items-center justify-center gap-6 p-8">
            <div class="flex flex-col items-center gap-3">
              <IconWrapper class="size-96">
                <MiniPodletIcon />
              </IconWrapper>
              <h2 class="text-2xl font-semibold text-base-content">How can I help you?</h2>
              <p class="text-base-content/70 text-sm">Start a conversation below</p>
            </div>
            <div class="w-full max-w-3xl">
              <ChatInputs />
            </div>
          </div>
        </Show>

        <Show when={state.error}>
          <div class="w-full max-w-3xl mx-auto px-4 py-2">
            <div class="alert alert-error alert-sm">
              <svg xmlns="http://www.w3.org/2000/svg" class="size-5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
                <path stroke-linecap="round" stroke-linejoin="round" d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126ZM12 15.75h.007v.008H12v-.008Z" />
              </svg>
              <span class="text-sm">{state.error}</span>
              <button class="btn btn-ghost btn-xs" onClick={() => setState({ error: undefined })}>Dismiss</button>
            </div>
          </div>
        </Show>

        <Show when={state.messages.length > 0}>
          <div class="flex-1 flex flex-col min-h-0 relative">
            <div class="flex-1 relative min-h-0">
              <div
                ref={el => scrollRef = el}
                class="absolute inset-0 overflow-y-auto overflow-x-hidden p-4 space-y-4"
              >
                <div class="w-full max-w-3xl mx-auto">
                  <Conversation messages={state.messages} />
                </div>
              </div>
            </div>

            <Show when={state.status === 'awaiting_approval'}>
              <div class="shrink-0 w-full px-4 pt-2">
                <div class="max-w-3xl mx-auto">
                  <ApprovalPanel />
                </div>
              </div>
            </Show>

            <Show when={state.status !== 'awaiting_approval'}>
              <div class="shrink-0 w-full p-4 border-t border-base-content/10 bg-base-100 z-10">
                <div class="max-w-3xl mx-auto flex justify-center">
                  <ChatInputs />
                </div>
              </div>
            </Show>
          </div>
        </Show>

      </Show>
    </div>
  );
}
