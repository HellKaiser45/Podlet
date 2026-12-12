import { join } from 'node:path'
import { ModelConfig } from "../types"
import { SerialQueue } from "../utils/serial-queue"

const CAPABILITY_FLAGS = ["image", "video", "audio", "file"] as const;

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


/**
 * A patch field may be an explicit `null`, which means "remove this field"
 * rather than "store null" (that is how the model editor clears a field).
 */
export type ModelPatch = {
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
