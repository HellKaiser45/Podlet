import AgentDropdown from "./agentDropdown";
import IconWrapper from "../../ui/iconWrapper";
import { createEffect, onMount, Show } from "solid-js";
import { callstreamandhandleevents, state, stopStream, uploading } from "../../../stores/chat.store";
import { selectedAgent } from "../../../stores/chatInput.store";
import { setAttachments, attachments } from "../../../stores/attachements.store";
import { focusRequest, draftText, setDraftText } from "../../../stores/composer.store";
import { agents, loadAgents } from "../../../stores/agent-builder.store";
import { loadModels, modelKind, models } from "../../../stores/models.store";

export default function UserMessageSend() {
  let textareaRef: HTMLTextAreaElement | undefined;

  // What the selected agent's model produces decides the placeholder: a
  // generator agent is asked for a prompt (or a line to speak), not for chat.
  const kind = () => {
    const agentId = selectedAgent();
    const agent = agentId ? agents()[agentId] : undefined;
    return modelKind(models()[agent?.model ?? ""]);
  };

  const placeholder = () => {
    if (uploading()) return "Uploading attachments...";
    switch (kind()) {
      case "image": return "DESCRIBE THE IMAGE ...";
      case "video": return "DESCRIBE THE MOTION ...";
      case "speech": return "TYPE THE TEXT TO SPEAK ...";
      default: return "START TALKING TO PODLET ...";
    }
  };

  onMount(() => {
    void loadModels();
    if (Object.keys(agents()).length === 0) void loadAgents();
  });

  // The artifact card's ANIMATE flow prefills the composer and asks for the
  // caret; the element lives here, so the request is served here.
  createEffect(() => {
    focusRequest();
    if (textareaRef) textareaRef.focus();
  });

  function autoResize(el: HTMLTextAreaElement) {
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }

  // The draft lives in the composer store, so voice input can append to it while
  // this component owns the textarea: resizing has to follow outside writes too.
  createEffect(() => {
    draftText();
    if (textareaRef) autoResize(textareaRef);
  });

  async function send() {
    if (state.status === "running") return;
    const agentId = selectedAgent();
    if (!agentId) throw new Error("No agent selected");
    const text = draftText().trim();
    if (!text && attachments().length === 0) return;
    callstreamandhandleevents(draftText());
    setAttachments([]);
    setDraftText("");
    if (textareaRef) {
      textareaRef.style.height = "auto";
    }
  }

  function handleKeyDown(e: KeyboardEvent) {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (state.status !== "running" && selectedAgent()) {
        send();
      }
    }
  }

  return (
    <>
      <fieldset class="fieldset w-full">
        <AgentDropdown />
        <textarea
          ref={textareaRef}
          onInput={(e) => {
            setDraftText(e.currentTarget.value);
            autoResize(e.currentTarget);
          }}
          onKeyDown={handleKeyDown}
          value={draftText()}
          class="textarea textarea-ghost w-full resize-none p-0 min-h-8 max-h-32 overflow-y-auto leading-relaxed focus:outline-none"
          rows="1"
          placeholder={placeholder()}
        />
      </fieldset>
      <Show
        when={state.status === "running"}
        fallback={
          <button
            onClick={send}
            class="btn btn-ghost flex flex-col items-center justify-center h-14 w-10 bg-base-300 border border-base-content/20 shadow-md active:shadow-inner active:scale-95 transition-transform shrink-0"
            classList={{ "btn-disabled": !selectedAgent() }}
          >
            <IconWrapper class="size-5 mb-0.5">
              <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
                <path d="M6.85046 13.4005C5.74589 13.4005 4.85046 12.5051 4.85046 11.4005V3.40051H2.85046V11.4005C2.85046 13.6097 4.64132 15.4005 6.85046 15.4005H17.156L13.3714 19.1852L14.7856 20.5994L21.1495 14.2354L14.7856 7.87146L13.3714 9.28567L17.4862 13.4005H6.85046Z" fill="currentColor" />
              </svg>
            </IconWrapper>
            <span class="text-[10px] leading-none opacity-60">ENTER</span>
          </button>
        }
      >
        <button
          onClick={stopStream}
          class="btn btn-error flex flex-col items-center justify-center h-14 w-10 bg-error text-error-content border border-error shadow-md active:shadow-inner active:scale-95 transition-transform shrink-0"
        >
          <IconWrapper class="size-5 mb-0.5">
            <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
              <rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor" />
            </svg>
          </IconWrapper>
          <span class="text-[10px] leading-none">STOP</span>
        </button>
      </Show>
      <span aria-live="polite" class="sr-only">
        {state.status === "running" ? "Generating…" : ""}
      </span>
    </>
  );
}