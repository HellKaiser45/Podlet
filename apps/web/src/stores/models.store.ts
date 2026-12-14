import { createSignal } from "solid-js";
import type { ModelConfig } from "./agent-builder.store";
import type { ModelCapabilities, ModelKind } from "./agent-builder.store";
import { loadAgents } from "./agent-builder.store";
import type { DeleteResult, MutationResult } from "./resources.store";

// ─── Base URL (same convention as agent-builder.store) ───────────────────────

const BASE = (import.meta.env.VITE_API_URL ?? "http://localhost:3000") + "/api";

// ─── Signals ─────────────────────────────────────────────────────────────────

const [models, setModels] = createSignal<Record<string, ModelConfig>>({});
const [selectedModelName, setSelectedModelName] = createSignal<string | null>(
  null
);

export { models, selectedModelName };

export type ModelMutation =
  | { ok: true; model: ModelConfig }
  | { ok: false; error: string };

/**
 * A PUT body. `null` on a clearable field tells the gateway to drop it from
 * the saved entry; omitting it leaves the stored value untouched.
 */
export type ModelPatch = Partial<
  Omit<
    ModelConfig,
    "api_key_name" | "base_url" | "temperature" | "request_body" | "kind"
  >
> & {
  api_key_name?: string | null;
  base_url?: string | null;
  temperature?: number | null;
  request_body?: Record<string, unknown> | null;
  kind?: ModelKind | null;
};

// ─── Helpers ─────────────────────────────────────────────────────────────────

async function readBody(res: Response): Promise<any> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

function errorText(body: any, fallback: string): string {
  if (body && typeof body.error === "string" && body.error) return body.error;
  return fallback;
}

// ─── Actions ─────────────────────────────────────────────────────────────────

export function selectModel(name: string | null): void {
  setSelectedModelName(name);
}

export async function loadModels(): Promise<Record<string, ModelConfig> | null> {
  try {
    const res = await fetch(BASE + "/models/all");
    if (!res.ok) return null;
    const body = await readBody(res);
    const record =
      body && typeof body === "object"
        ? (body as Record<string, ModelConfig>)
        : {};
    setModels(record);
    return record;
  } catch {
    return null;
  }
}

export async function createModel(
  name: string,
  config: ModelConfig
): Promise<ModelMutation> {
  try {
    const res = await fetch(BASE + "/models", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, config }),
    });
    const body = await readBody(res);
    if (res.status === 409) return { ok: false, error: "model already exists" };
    if (!res.ok) return { ok: false, error: errorText(body, "create failed") };
    const model = (body && body.config ? body.config : config) as ModelConfig;
    setModels((prev) => ({ ...prev, [name]: model }));
    return { ok: true, model };
  } catch {
    return { ok: false, error: "network error" };
  }
}

export async function updateModel(
  name: string,
  patch: ModelPatch
): Promise<ModelMutation> {
  try {
    const res = await fetch(BASE + "/models/" + encodeURIComponent(name), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });
    const body = await readBody(res);
    if (!res.ok) return { ok: false, error: errorText(body, "update failed") };
    const current = models()[name] ?? ({} as ModelConfig);
    const model = {
      ...current,
      ...((body && body.config ? body.config : patch) as unknown as ModelConfig),
    } as ModelConfig;
    setModels((prev) => ({ ...prev, [name]: model }));
    return { ok: true, model };
  } catch {
    return { ok: false, error: "network error" };
  }
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string");
}

/**
 * `409` means agents still reference the model: `referencedBy` says which. The
 * same call with `cascade = true` detaches the model from those agents first.
 */
export async function deleteModel(
  name: string,
  cascade = false
): Promise<DeleteResult> {
  try {
    const res = await fetch(
      BASE + "/models/" + encodeURIComponent(name) + (cascade ? "?cascade=true" : ""),
      { method: "DELETE" }
    );
    const body = await readBody(res);
    if (res.status === 409) {
      return {
        ok: false,
        status: 409,
        error: errorText(body, "still in use"),
        referencedBy: stringList(body?.referencedBy),
      };
    }
    if (!res.ok) {
      return { ok: false, status: res.status, error: errorText(body, "delete failed") };
    }
    setModels((prev) => {
      const next = { ...prev };
      delete next[name];
      return next;
    });
    const detachedFrom = stringList(body?.detachedFrom);
    if (detachedFrom.length > 0) void loadAgents();
    return { ok: true, detachedFrom };
  } catch {
    return { ok: false, status: 0, error: "network error" };
  }
}

const GLYPHS: Record<ModelKind, "IMG" | "VID" | "TTS"> = {
  image: "IMG",
  video: "VID",
  speech: "TTS",
};

/**
 * Asks the gateway what a provider/model pair produces. `kind` is the generator
 * type (null for chat models and for models the detector does not treat as a
 * generator); `mode` is litellm's raw mode string, and null means litellm does
 * not know the model at all. It never probes the provider or costs money, so on
 * failure both fields are null and the caller keeps Chat selected.
 */
export async function detectModel(
  provider: string,
  model: string,
  baseUrl?: string
): Promise<{ kind: ModelKind | null; mode: string | null }> {
  try {
    const res = await fetch(BASE + "/models/detect", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        provider,
        model,
        base_url: baseUrl && baseUrl !== "" ? baseUrl : null,
      }),
    });
    if (!res.ok) return { kind: null, mode: null };
    const body = await readBody(res);
    const kind = body?.kind;
    const mode = body?.mode;
    return {
      kind: kind === "image" || kind === "video" || kind === "speech" ? kind : null,
      mode: typeof mode === "string" ? mode : null,
    };
  } catch {
    return { kind: null, mode: null };
  }
}

/** The model's kind, with `chat` standing in for a stored absence. */
export function modelKind(config: ModelConfig | undefined): ModelKind | "chat" {
  return config?.kind ?? "chat";
}

/** Short fixed-width tag for a row; chat models get nothing. */
export function modelGlyph(kind: ModelKind | "chat"): "IMG" | "VID" | "TTS" | "" {
  return kind === "chat" ? "" : GLYPHS[kind];
}

/** The stored capability object, or all-false when the model declares none. */
export function modelInputs(config: ModelConfig | undefined): ModelCapabilities {
  return {
    image: config?.capabilities?.image ?? false,
    video: config?.capabilities?.video ?? false,
    audio: config?.capabilities?.audio ?? false,
    file: config?.capabilities?.file ?? false,
  };
}

/**
 * Flips one input capability on the model itself. The gateway requires the full
 * four-key object, so the whole map is rebuilt from what is stored.
 */
export async function setModelCapability(
  modelName: string,
  flag: keyof ModelCapabilities,
  value: boolean
): Promise<MutationResult> {
  const current = models()[modelName];
  if (!current) return { ok: true };
  const before = modelInputs(current)[flag];

  const revertOne = () => {
    setModels((prev) => {
      const entry = prev[modelName];
      if (!entry) return prev;
      const reverted = { ...modelInputs(entry), [flag]: before };
      return { ...prev, [modelName]: { ...entry, capabilities: reverted } };
    });
  };

  const capabilities = { ...modelInputs(current), [flag]: value };

  setModels((prev) => ({
    ...prev,
    [modelName]: { ...prev[modelName], capabilities },
  }));

  try {
    const res = await fetch(BASE + "/models/" + encodeURIComponent(modelName), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ capabilities }),
    });
    const body = await readBody(res);
    if (!res.ok) {
      revertOne();
      return { ok: false, status: res.status, error: errorText(body, "update failed") };
    }
    return { ok: true };
  } catch {
    revertOne();
    return { ok: false, status: 0, error: "network error" };
  }
}

export async function fetchSecretStatus(): Promise<Record<string, boolean>> {
  try {
    const res = await fetch(BASE + "/secrets");
    if (!res.ok) return {};
    const body = await readBody(res);
    const list = Array.isArray(body?.secrets) ? body.secrets : [];
    const out: Record<string, boolean> = {};
    for (const entry of list) {
      if (entry && typeof entry.name === "string") {
        out[entry.name] = entry.set === true;
      }
    }
    return out;
  } catch {
    return {};
  }
}

/** Returns null on success, or the server's error text. */
export async function saveSecret(
  name: string,
  value: string
): Promise<string | null> {
  try {
    const res = await fetch(BASE + "/secrets/" + encodeURIComponent(name), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ value }),
    });
    const body = await readBody(res);
    if (!res.ok) return errorText(body, "could not save key");
    return null;
  } catch {
    return "network error";
  }
}