import { join } from 'node:path'
import { ModelConfig, ModelKind } from "../types"
import { SerialQueue } from "../utils/serial-queue"

const CAPABILITY_FLAGS = ["image", "video", "audio", "file"] as const;

export const MODEL_KINDS: readonly ModelKind[] = ["image", "video", "speech"];

/** True when `value` is one of the generator kinds a model may declare. */
export function isModelKind(value: unknown): value is ModelKind {
  return typeof value === "string" && (MODEL_KINDS as readonly string[]).includes(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Capabilities are all-or-nothing on load: either the entry is a plain object
 * carrying exactly the four boolean flags, or the field is dropped. A
 * hand-edited models.json must never crash the gateway.
 */
function hasValidCapabilities(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  if (Object.keys(value).length !== CAPABILITY_FLAGS.length) return false;
  return CAPABILITY_FLAGS.every((flag) => typeof value[flag] === "boolean");
}

/** Keys Podlet owns on the LiteLLM call; a model's `request_body` may not set them. */
export const RESERVED_REQUEST_BODY_KEYS = [
  'model',
  'messages',
  'stream',
  'tools',
  'functions',
  'input',
  'prompt',
  'input_reference',
  'image',
  'api_key',
  'api_base',
] as const;

/** Max serialized size of one model's `request_body`. */
export const MAX_REQUEST_BODY_BYTES = 8 * 1024;

/**
 * Returns an error message for an unusable `request_body`, or null when it is
 * a plain JSON object within the reserved-key and size limits.
 */
export function validateRequestBody(value: unknown): string | null {
  if (!isPlainObject(value)) {
    return 'request_body must be a JSON object';
  }
  const reserved = RESERVED_REQUEST_BODY_KEYS.find((key) => key in value);
  if (reserved) {
    return `request_body may not set the reserved key "${reserved}"`;
  }
  const size = new TextEncoder().encode(JSON.stringify(value)).length;
  if (size > MAX_REQUEST_BODY_BYTES) {
    return `request_body is ${size} bytes when serialized (max ${MAX_REQUEST_BODY_BYTES})`;
  }
  return null;
}


/**
 * A patch field may be an explicit `null`, which means "remove this field"
 * rather than "store null" (that is how the model editor clears a field).
 */export type ModelPatch = {
  [K in keyof ModelConfig]?: ModelConfig[K] | null;
};

export default class ModelsManager {
  private filepath: string;
  models: Record<string, ModelConfig> = {};
  private serialQueue = new SerialQueue();

  constructor(path: string) {
    this.filepath = join(path, "models.json")
  }


  async init() {
    const file = Bun.file(this.filepath);
    if (!(await file.exists())) {
      this.models = {};
      return;
    }
    this.models = await file.json();
    // Legacy: reasoning_effort used to live on the model config. It is now an
    // agent-level setting, so drop any value still present in models.json.
    for (const config of Object.values(this.models)) {
      const raw = config as unknown as Record<string, unknown>;
      delete raw.reasoning_effort;
      if ("capabilities" in raw && !hasValidCapabilities(raw.capabilities)) {
        delete raw.capabilities;
      }
      // `kind` is optional and absent means "chat model"; a hand-edited bogus
      // value is dropped rather than rejecting the whole entry.
      if ("kind" in raw && raw.kind !== undefined && !isModelKind(raw.kind)) {
        delete raw.kind;
      }
      // Legacy: provider-run tool names used to live on the model entry. Nothing
      // in the request path reads them any more, so an old entry loads with the
      // key ignored (and it is dropped the next time the entry is saved).
      delete raw.provider_tools;
      if ("request_body" in raw && validateRequestBody(raw.request_body) !== null) {
        delete raw.request_body;
      }
    }
  }

  load(name: string) {
    return this.models[name]
  }

  async create(name: string, config: ModelConfig): Promise<ModelConfig> {
    return this.serialQueue.enqueue(async () => {
      if (this.models[name]) {
        throw new Error('Model already exists: ' + name);
      }
      this.models[name] = config;
      await this.save();
      return config;
    });
  }

  async update(name: string, partial: ModelPatch): Promise<ModelConfig> {
    return this.serialQueue.enqueue(async () => {
      if (!this.models[name]) {
        throw new Error('Model not found: ' + name);
      }
      this.models[name] = { ...this.models[name], ...partial } as ModelConfig;
      // Merge semantics: a top-level null means "remove this field", not
      // "store null". The UI clears a base_url / api_key_name / temperature
      // by sending null, and the saved entry must not keep the stale value.
      const merged = this.models[name] as unknown as Record<string, unknown>;
      for (const key of Object.keys(merged)) {
        if (merged[key] === null) delete merged[key];
      }
      await this.save();
      return this.models[name];
    });
  }

  async delete(name: string): Promise<void> {
    return this.serialQueue.enqueue(async () => {
      if (!this.models[name]) {
        throw new Error('Model not found: ' + name);
      }
      delete this.models[name];
      await this.save();
    });
  }

  private async save(): Promise<void> {
    await Bun.write(this.filepath, JSON.stringify(this.models, null, 2));
  }
}
