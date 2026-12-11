import { Show } from "solid-js";
import IconWrapper from "../../ui/iconWrapper";
import PlusIcon from "../../ui/icons/plus";
import UserMessageSend from "./userMessageSend";
import VoiceInput from "./voiceInput";
import AttachmentBadges from "../chatBox/attachmentBadges";
import {
  attachmentError,
  attachments,
  processFile,
  setAttachmentError,
} from "../../../stores/attachements.store";

export default function ChatInputs() {
  return (
    <div class="flex flex-col w-full max-w-2xl">
      <AttachmentBadges items={attachments()} />
      <Show when={attachmentError()}>
        <p class="text-[10px] font-mono text-error/80 px-1 pb-0.5">{attachmentError()}</p>
      </Show>
      <div class="join justify-center items-center border border-base-content/20 bg-base-200 gap-2 p-1 focus-within:border-primary/50 focus-within:shadow-[0_0_0_2px] focus-within:shadow-primary/20 transition-all">
        <label
          class="btn btn-outline btn-secondary btn-circle btn-sm shrink-0 cursor-pointer"
          title="Any UTF-8 text file, office document, PDF or image. Size limits come from the gateway."
        >
          <input
            type="file"
            class="hidden"
            multiple
            onChange={async (e) => {
              const input = e.currentTarget;
              const picked = Array.from(input.files ?? []);
              input.value = "";
              try {
                await processFile(picked);
              } catch (err) {
                setAttachmentError(err instanceof Error ? err.message : String(err));
              }
            }}
          />
          <IconWrapper class="size-4">
            <PlusIcon />
          </IconWrapper>
        </label>
        <VoiceInput />
        <UserMessageSend />
      </div>
    </div>

  )
}