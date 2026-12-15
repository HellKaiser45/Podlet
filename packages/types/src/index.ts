export type {
  ChatCompletionTool,
  ChatCompletionChunk,
  ChatCompletionMessageToolCall,
  ChatCompletionMessageParam,
  ChatCompletionAssistantMessageParam,
  ChatCompletionUserMessageParam,
  ChatCompletionContentPart,
} from 'openai/resources/chat/completions'

import type { ChatCompletionContentPart } from 'openai/resources/chat/completions'

/**
 * A content part the gateway may send to litellm. OpenAI's union has no
 * `video_url` member, but litellm's Gemini path accepts one, so the union is
 * widened here once instead of being cast at every call site.
 */
export type PodletContentPart =
  | ChatCompletionContentPart
  | { type: 'video_url'; video_url: { url: string } }

/**
 * Env var litellm reads for a provider: "openrouter" -> "OPENROUTER_API_KEY".
 * Trimmed, uppercased, every char outside A-Z0-9 replaced with `_`, then
 * `_API_KEY` appended.
 */
export function keyNameForProvider(provider: string): string {
  return provider.trim().toUpperCase().replace(/[^A-Z0-9]/g, '_') + '_API_KEY'
}

//==============================
// CONFIG
// =============================

export interface ConfigFile {
  server?: {
    port?: number;
    host?: string;
    pythonPort?: number;
    webPort?: number;
  };
  database?: {
    path?: string;
  };
  features?: {
    safemode?: boolean;
    vision?: {
      enabled?: boolean;
      max_images_per_call?: number;
    };
  };
  sandbox?: {
    /** Absolute paths the jailed shell may READ. Never writable. */
    readablePaths?: string[];
  };
}

/**
 * Resolved sandbox settings. `readablePaths` only ever widens READS inside the
 * Landlock jail; the writable set stays confined to the run's artifacts/,
 * .tmp/ and .cache/ no matter what is configured here.
 */
export interface SandboxSettings {
  readablePaths: string[];
}

export interface VisionSettings {
  enabled: boolean;
  max_images_per_call: number;
}

/**
 * One image returned by `see_image`. Defined once here so the tool that
 * produces the receipt and the hydration pass that consumes it agree on the
 * shape without duplicating it.
 */
export interface SeeImageReceipt {
  vpath: string;
  id: string;
  sha: string;
  source: {
    mime: string;
    width: number;
    height: number;
    bytes: number;
    mtime_ms: number; // source file mtime in ms at view time
  };
  rendered: {
    mime: string;
    width: number;
    height: number;
    bytes: number;
    format: 'png' | 'jpeg';
  };
  tokens_est: number;
  dropped_from_context: boolean;
}

export interface AppConfig {
  podletDir: string;
  dbName: string;
  llmApiUrl: string;
  port: number;
  host: string;
  pythonPort: number;
  webPort: number;
  dbPath: string;
  corsOrigin: string;
  safemode: boolean;
  vision: VisionSettings;
  sandbox: SandboxSettings;
}
