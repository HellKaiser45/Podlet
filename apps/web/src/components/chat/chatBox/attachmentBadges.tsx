import { For, Match, Show, Switch } from "solid-js";
import IconWrapper from "../../ui/iconWrapper";
import FileIcon from "../../ui/icons/fileIcon";
import { removeAttachment } from "../../../stores/attachements.store";
import type { AttachmentType } from "../../../types/files";

type BadgeItem = { name: string, type: AttachmentType }
type Props = { items?: BadgeItem[] }

/**
 * FileIcon only knows the gateway's stored file kinds (text / image), so audio
 * and video get their own glyphs here rather than being mislabelled as text.
 */
function MediaIcon(props: { type: AttachmentType }) {
  return (
    <IconWrapper class="size-3">
      <Switch fallback={<FileIcon file={{ id: 'tshf', type: 'text', name: 'file', vpath: "osef" }} />}>
        <Match when={props.type === "text" || props.type === "image"}>
          <FileIcon file={{ id: 'tshf', type: props.type === "image" ? "image" : "text", name: 'file', vpath: "osef" }} />
        </Match>
        <Match when={props.type === "audio"}>
          <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
            <path d="M9 18V6l10-2v12" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
            <circle cx="6.5" cy="18" r="2.5" stroke="currentColor" stroke-width="2" />
            <circle cx="16.5" cy="16" r="2.5" stroke="currentColor" stroke-width="2" />
          </svg>
        </Match>
        <Match when={props.type === "video"}>
          <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
            <rect x="3" y="6" width="12" height="12" rx="2" stroke="currentColor" stroke-width="2" />
            <path d="M15 11l5-3v8l-5-3" stroke="currentColor" stroke-width="2" stroke-linejoin="round" />
          </svg>
        </Match>
      </Switch>
    </IconWrapper>
  );
}

export default function AttachmentBadges(props: Props) {
  return (
    <div class="flex gap-1 mb-0.5 flex-wrap">
      <For each={props.items ?? []}>
        {(item) => (
          <div class="badge text-base-content/66 text-xs">
            <MediaIcon type={item.type} />
            {item.name}
            <Show when={item.type === "audio" || item.type === "video"}>
              <span class="uppercase text-[9px] tracking-wide opacity-60">{item.type}</span>
            </Show>
            <svg
              xmlns="http://www.w3.org/2000/svg"
              fill="none"
              viewBox="0 0 24 24"
              stroke-width="2.5"
              stroke="currentColor"
              class="size-4 hover:text-error"
              onClick={() => removeAttachment(item.name)}
            >
              <path
                stroke-linecap="round"
                stroke-linejoin="round"
                d="M6 18 18 6M6 6l12 12"
              />
            </svg>
          </div>
        )}
      </For>
    </div>
  );
}