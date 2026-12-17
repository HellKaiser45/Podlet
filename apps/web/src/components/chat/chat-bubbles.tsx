import { ChatCompletionMessageParam } from "@podlet/types";
import { state } from "../../stores/chat.store";
import IconWrapper from "../ui/iconWrapper";
import PodletIcon from "../ui/icons/PodletIcon";
import ArtifactCard from "./artifact-card";
import { messageArtifacts } from "../../types/artifacts";
import { For, Show, createMemo, createSignal, onCleanup } from "solid-js";
import { renderMarkdown } from "../../utils/markdown";

/** Shows COPY; flips to COPIED for ~1.5s after copying the raw markdown source. */
function CopyButton(props: { text: string }) {
  const [copied, setCopied] = createSignal(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => { if (timer) clearTimeout(timer); });

  async function copy() {
    try {
      await navigator.clipboard.writeText(props.text);
    } catch {
      return;
    }
    setCopied(true);
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => setCopied(false), 1500);
  }

  return (
    <button
      type="button"
      onClick={copy}
      aria-label="Copy message"
      class="absolute top-1 right-1 z-10 flex items-center justify-center min-w-6 h-5 px-1.5 border border-base-content/40 bg-base-200 text-[9px] font-mono uppercase tracking-wider text-base-content/70 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 focus:opacity-100 transition-opacity"
    >
      {copied() ? "COPIED" : "COPY"}
    </button>
  );
}

/**
 * Extract plain text from a message for markdown rendering.
 * Filters out image_url blocks — only text remains.
 */
function extractText(content: ChatCompletionMessageParam['content']): string {
  if (!content) return '';
  if (typeof content === 'string') return content;
  return content
    .filter((part: any) => part.type === 'text')
    .map((part: any) => part.text ?? '')
    .join('');
}

/**
 * Check if a message contains image blocks.
 */
function hasImages(content: ChatCompletionMessageParam['content']): boolean {
  if (typeof content === 'string') return false;
  return Array.isArray(content) && content.some((part: any) => part.type === 'image_url');
}

/**
 * Extract image URLs from a message content array.
 */
function extractImages(content: ChatCompletionMessageParam['content']): string[] {
  if (typeof content === 'string') return [];
  return content
    ?.filter((part: any) => part.type === 'image_url')
    .map((part: any) => part.image_url?.url ?? '')
    ?? [];
}
/**
 * Extract URLs of one native media part kind (audio_url / video_url). The parts
 * are display-only object URLs built by chat.store; the gateway owns the bytes.
 */
function extractMediaUrls(content: ChatCompletionMessageParam['content'], kind: 'audio_url' | 'video_url'): string[] {
  if (typeof content === 'string') return [];
  return content
    ?.filter((part: any) => part.type === kind)
    .map((part: any) => part[kind]?.url ?? '')
    ?? [];
}

export default function ChatBubble(props: { message: ChatCompletionMessageParam }) {
  const content = () => props.message.content;
  const isUser = () => props.message.role === 'user';

  const renderedHtml = createMemo(() => {
    return renderMarkdown(extractText(content()), { breaks: true });
  });

  const images = createMemo(() => extractImages(content()));
  const hasImageBlocks = createMemo(() => hasImages(content()));
  const audios = createMemo(() => extractMediaUrls(content(), 'audio_url'));
  const videos = createMemo(() => extractMediaUrls(content(), 'video_url'));

  // User message bubble: show text + image previews
  if (isUser()) {
    return (
      <div class="chat chat-end mb-2 group">
        <div class="chat-bubble chat-bubble-primary max-w-[85%] @md:max-w-[70%] flex flex-col gap-2 relative">
          <CopyButton text={extractText(content())} />
          {/* Text part */}
          <div>{extractText(content())}</div>
          {/* Image previews */}
          {hasImageBlocks() && (
            <div class="flex flex-wrap gap-2">
              {images().map(url => (
                <img
                  src={url}
                  alt="User attachment"
                  class="max-h-48 max-w-full rounded-lg object-contain"
                  loading="lazy"
                />
              ))}
            </div>
          )}
          {/* Audio / video previews: object URLs from chat.store, no fetch */}
          {audios().map(url => (
            <audio controls src={url} class="max-w-full" />
          ))}
          {videos().map(url => (
            <video controls src={url} class="max-h-48 max-w-full rounded-lg" />
          ))}
        </div>
      </div>
    );
  }

  // Assistant message bubble: generated media cards, then markdown rendering.
  // An artifact counts as content: a generator turn has no text until its
  // fallback line, and the typing dots must not run under the skeleton.
  const artifacts = createMemo(() => messageArtifacts(props.message));
  const text = createMemo(() => extractText(content()));
  const isEmpty = createMemo(() => !text() && !hasImageBlocks() && artifacts().length === 0);

  return (
    <div class="chat chat-start mb-2 w-full group">
      <div class="chat-header opacity-60 text-sm mb-1">
        <IconWrapper class="size-6">
          <PodletIcon />
        </IconWrapper>
        <span class="ml-1">【PODLET】</span>
      </div>

      <div class="chat-bubble chat-bubble-neutral p-4 max-w-[90%] overflow-x-auto relative">
        <CopyButton text={text()} />
        <Show when={artifacts().length > 0}>
          <div class="flex flex-col gap-3 w-full mb-2">
            <For each={artifacts()}>{(artifact) => <ArtifactCard artifact={artifact} />}</For>
          </div>
        </Show>
        {isEmpty() && state.status === 'running' && (
          <div class="flex items-center gap-1 px-4 py-2">
            <span class="size-2 bg-base-content/40 rounded-full animate-bounce" style={{ "animation-delay": "0ms" }} />
            <span class="size-2 bg-base-content/40 rounded-full animate-bounce" style={{ "animation-delay": "150ms" }} />
            <span class="size-2 bg-base-content/40 rounded-full animate-bounce" style={{ "animation-delay": "300ms" }} />
          </div>
        )}
        <Show when={text()}>
          <div
            class="prose prose-sm prose-invert max-w-none 
                   prose-table:table-auto prose-table:w-full prose-table:border-collapse
                   prose-th:border prose-th:p-2 prose-th:bg-base-300
                   prose-td:border prose-td:p-2
                   prose-pre:p-0 prose-pre:bg-transparent"
            innerHTML={renderedHtml()}
          />
        </Show>
      </div>
    </div>
  );
}
