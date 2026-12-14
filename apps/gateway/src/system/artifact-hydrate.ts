import type { ChatCompletionContentPart } from 'openai/resources/chat/completions';
import type { GeneratedArtifact, LiteLLMMessage, ResolvedCapabilities } from '../types';
import type { VirtualFileSystem } from './sandbox';
import { prepareImage } from './vision';

/**
 * `artifacts` is a Podlet-side field: providers reject unknown message keys, so
 * it never reaches the request. It is removed from every message, always.
 */
function withoutArtifacts(message: LiteLLMMessage): LiteLLMMessage {
  if (!('artifacts' in message)) return message;
  const { artifacts: _dropped, ...rest } = message as LiteLLMMessage & {
    artifacts?: GeneratedArtifact[];
  };
  return rest as LiteLLMMessage;
}

/** One `image_url` part carrying the file's prepared bytes, or null if unreadable. */
async function imagePart(
  vfs: VirtualFileSystem,
  artifact: GeneratedArtifact,
): Promise<ChatCompletionContentPart | null> {
  try {
    const realPath = vfs.resolveVirtual(artifact.path);
    const bytes = new Uint8Array(await Bun.file(realPath).arrayBuffer());
    const prepared = await prepareImage(bytes, artifact.mime ?? '');
    if (prepared.ok === false) return null;
    return {
      type: 'image_url',
      image_url: {
        url: `data:${prepared.mime};base64,${Buffer.from(prepared.bytes).toString('base64')}`,
      },
    };
  } catch {
    return null;
  }
}

/**
 * Turn stored generation artifacts into something a chat model can read.
 *
 * A generated image is sent as a real image part when the bound model accepts
 * image input (`caps.image`), and named in a text notice otherwise — so a user
 * who switches back to a chat agent can ask about a picture produced earlier.
 *
 * Image parts never ride on the assistant message: assistant content is
 * text-only on OpenAI-shaped APIs (Anthropic allows text/tool_use only), so the
 * pixels travel in a follow-up `user` message, exactly as
 * `hydrateVisionHistory` does for `see_image`.
 *
 * Video and speech are always text notices: no chat provider takes them inline.
 *
 * Pure with respect to `history`: the input array and every message in it are
 * left untouched; a new array with new messages is returned.
 */
export async function hydrateArtifactHistory(
  history: LiteLLMMessage[],
  vfs: VirtualFileSystem,
  caps: ResolvedCapabilities,
): Promise<LiteLLMMessage[]> {
  const output: LiteLLMMessage[] = [];

  for (const message of history) {
    const clean = withoutArtifacts(message);
    const artifacts = (message as { artifacts?: unknown }).artifacts;

    if (message.role !== 'assistant' || !Array.isArray(artifacts) || artifacts.length === 0) {
      output.push(clean);
      continue;
    }

    const parts: ChatCompletionContentPart[] = [];
    const imageParts: ChatCompletionContentPart[] = [];
    const imagePaths: string[] = [];

    for (const raw of artifacts as GeneratedArtifact[]) {
      if (!raw || typeof raw !== 'object') continue;

      if (raw.kind === 'image') {
        if (raw.status !== 'done') continue;
        const part = caps.image ? await imagePart(vfs, raw) : null;
        if (part) {
          imageParts.push(part);
          imagePaths.push(raw.path);
        } else {
          parts.push({ type: 'text', text: `[Generated image: ${raw.path}]` });
        }
      } else if (raw.kind === 'video') {
        parts.push({ type: 'text', text: `[Generated video: ${raw.path}]` });
      } else if (raw.kind === 'speech') {
        parts.push({ type: 'text', text: `[Generated speech: ${raw.path}]` });
      }
    }

    // Text notices are valid assistant content; image parts are not.
    let assistant = clean;
    if (parts.length > 0) {
      const content = (clean as { content?: unknown }).content;
      const base: ChatCompletionContentPart[] = Array.isArray(content)
        ? (content as ChatCompletionContentPart[])
        : [{ type: 'text', text: typeof content === 'string' ? content : '' }];

      assistant = { ...clean, content: [...base, ...parts] } as LiteLLMMessage;
    }

    output.push(assistant);

    if (imageParts.length > 0) {
      output.push({
        role: 'user',
        content: [
          { type: 'text', text: 'Images generated earlier in this conversation:' },
          ...imagePaths.map((path): ChatCompletionContentPart => ({ type: 'text', text: path })),
          ...imageParts,
          {
            type: 'text',
            text: 'Read these images directly when the user refers to them — do not write OCR or extraction code to read them.',
          },
        ],
      } as LiteLLMMessage);
    }
  }

  return output;
}
