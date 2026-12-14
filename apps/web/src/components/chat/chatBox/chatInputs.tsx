import { For, Show, createSignal, onMount } from "solid-js";
import IconWrapper from "../../ui/iconWrapper";
import PlusIcon from "../../ui/icons/plus";
import UserMessageSend from "./userMessageSend";
import VoiceInput from "./voiceInput";
import AttachmentBadges from "../chatBox/attachmentBadges";
import GenerationControls from "./generationControls";
import {
  attachmentError,
  attachments,
  processFile,
  setAttachmentError,
} from "../../../stores/attachements.store";
import { selectedAgent } from "../../../stores/chatInput.store";
import { agents, loadAgents } from "../../../stores/agent-builder.store";
import { loadModels, modelKind, models } from "../../../stores/models.store";
import { hasOverrides } from "../../../stores/generation.store";
import { referencePaths, removeReference } from "../../../stores/artifacts.store";

export default function ChatInputs() {
  // What the selected agent's model produces decides the whole input row.
  const kind = () => {
    const agentId = selectedAgent();
    const agent = agentId ? agents()[agentId] : undefined;
    return modelKind(models()[agent?.model ?? ""]);
  };
  // Local, unpersisted UI state: the generation row starts collapsed.
  const [showGeneration, setShowGeneration] = createSignal(false);
  const isGenerator = () => kind() !== "chat";
  const imageReferencesOnly = () => kind() === "image" || kind() === "video";
  const showsAttach = () => kind() !== "speech";  // Dictating text that will be spoken back is noise: speech agents lose the mic.
  const showsVoice = () => kind() !== "speech";

  // The chat surface needs the model kinds even when the dropdown has not been
  // opened yet; the dropdown's own load is the same call, so this is cheap.
  onMount(() => {
    void loadModels();
    if (Object.keys(agents()).length === 0) void loadAgents();
  });

  /** What the file picker offers; `undefined` means every file type. */
  const generatorAccept = (): string | undefined => {
    switch (kind()) {
      case "image":
        return "image/*";
      case "video":
        // Video agents take images as references and audio as the voice track.
        return "image/*,audio/*";
      default:
        return undefined;
    }
  };

  /** Generator agents only take the media the gateway can feed to the model. */
  const generatorOnlyTypes = () => kind() === "image" || kind() === "video";

  const accepts = (file: File) => {
    switch (kind()) {
      case "image":
        return file.type.startsWith("image/");
      case "video":
        return file.type.startsWith("image/") || file.type.startsWith("audio/");
      default:
        return true;
    }
  };

  const pickerTitle = () => {
    switch (kind()) {
      case "image":
        return "This agent generates images from an image reference: images only.";
      case "video":
        return "This agent generates video from image references and an optional audio track: images or audio.";
      default:
        return "Any UTF-8 text file, office document, PDF or image. Size limits come from the gateway.";
    }
  };

  async function pickFiles(picked: File[]) {
    if (picked.length === 0) return;
    try {
      if (generatorOnlyTypes()) {
        const allowed = picked.filter(accepts);
        const rejected = picked.filter((f) => !accepts(f));
        if (rejected.length > 0) {
          setAttachmentError(
            rejected
              .map(
                (f) =>
                  `"${f.name}" — this agent takes ${
                    kind() === "video" ? "images or audio" : "image references"
                  } only`,
              )
              .join("; "),
          );
        } else {
          setAttachmentError(null);
        }
        if (allowed.length === 0) return;
        await processFile(allowed);
        return;
      }
      await processFile(picked);
    } catch (err) {
      setAttachmentError(err instanceof Error ? err.message : String(err));
    }
  }

  const fileName = (path: string) => path.split("/").pop() || path;

  return (
    <div class="flex flex-col w-full max-w-2xl">
      <AttachmentBadges items={attachments()} />
      <Show when={referencePaths().length > 0}>
        <div class="flex flex-wrap gap-1 mb-0.5">
          <For each={referencePaths()}>
            {(path) => (
              <div class="badge text-base-content/66 text-xs">
                <span class="text-[10px] font-mono uppercase tracking-wider opacity-60">REFERENCE:</span>
                {fileName(path)}
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke-width="2.5"
                  stroke="currentColor"
                  class="size-4 hover:text-error"
                  onClick={() => removeReference(path)}
                >
                  <path stroke-linecap="round" stroke-linejoin="round" d="M6 18 18 6M6 6l12 12" />
                </svg>
              </div>
            )}
          </For>
        </div>
      </Show>
      <Show when={attachmentError()}>
        <p class="text-[10px] font-mono text-error/80 px-1 pb-0.5">{attachmentError()}</p>
      </Show>
      <Show when={isGenerator() && showGeneration()}>
        <GenerationControls />
      </Show>
      <div class="join justify-center items-center border border-base-content/20 bg-base-200 gap-2 p-1 focus-within:border-primary/50 focus-within:shadow-[0_0_0_2px] focus-within:shadow-primary/20 transition-all">
        <Show when={showsAttach()}>
          <label
            class="btn btn-outline btn-secondary btn-circle btn-sm shrink-0 cursor-pointer"
            title={pickerTitle()}
          >
            <input
              type="file"
              class="hidden"
              multiple
              accept={generatorAccept()}
              onChange={async (e) => {
                const input = e.currentTarget;
                const picked = Array.from(input.files ?? []);
                input.value = "";
                await pickFiles(picked);
              }}
            />
            <IconWrapper class="size-4">
              <PlusIcon />
            </IconWrapper>
          </label>
        </Show>
        <Show when={showsVoice()}>
          <VoiceInput />
        </Show>
        <Show when={isGenerator()}>
          <button
            type="button"
            class={`btn btn-outline btn-circle btn-sm shrink-0 ${
              hasOverrides() ? "btn-primary" : "btn-secondary"
            }`}
            title="Generation settings"
            aria-label="Generation settings"
            aria-expanded={showGeneration()}
            onClick={() => setShowGeneration((open) => !open)}
          >
            <IconWrapper class="size-4">
              <svg
                xmlns="http://www.w3.org/2000/svg"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <line x1="21" x2="14" y1="4" y2="4" />
                <line x1="10" x2="3" y1="4" y2="4" />
                <line x1="21" x2="12" y1="12" y2="12" />
                <line x1="8" x2="3" y1="12" y2="12" />
                <line x1="21" x2="16" y1="20" y2="20" />
                <line x1="12" x2="3" y1="20" y2="20" />
                <line x1="14" x2="14" y1="2" y2="6" />
                <line x1="8" x2="8" y1="10" y2="14" />
                <line x1="16" x2="16" y1="18" y2="22" />
              </svg>
            </IconWrapper>
          </button>
        </Show>
        <UserMessageSend />
      </div>
    </div>
  );
}
