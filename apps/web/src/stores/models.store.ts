import { createSignal } from "solid-js";
import { appbase } from "@podlet/api-client";
import type { ModelConfig } from "./agent-builder.store";
import type { ModelCapabilities, ModelKind } from "./agent-builder.store";
import { loadAgents } from "./agent-builder.store";
import type { DeleteResult, MutationResult } from "./resources.store";
import { asStringArray } from "../utils/api/http";

// ─── Eden client ─────────────────────────────────────────────────────────────

/**
 * Treaty takes the server root: the `/api` segment comes from the gateway's own
 * route tree, so this is `BASE` from http.ts without the `/api` suffix.
 */
const API_ROOT = import.meta.env.VITE_API_URL ?? "http://localhost:3000";

const api = appbase(API_ROOT).api;

// ─── Helpers ─────────────────────────────────────────────────────────────────

type Json = Record<string, unknown>;

/**
 * The Eden envelope every converted call unwraps: `data` on success,
 * `error` ({ status, value }) otherwise.
 */
type EdenResult = { data: unknown; error: unknown; status: number };

function asJson(value: unknown): Json | null {
  return value !== null && typeof value === "object" ? (value as Json) : null;
}

/** `{ status, value }` of a failed Eden call, or null when it succeeded. */
function failureOf(error: unknown): { status: number; value: unknown } | null {
  if (error === null || error === undefined) return null;
  if (typeof error !== "object") return { status: 0, value: error };
  const rec = error as Json;
  return { status: typeof rec.status === "number" ? rec.status : 0, value: rec.value };
}

/** Same message `errorText` produced from a raw fetch body. */
function edenErrorText(value: unknown, fallback: string): string {
  const message = asJson(value)?.error;
  return typeof message === "string" && message ? message : fallback;
}

// ─── Signals ─────────────────────────────────────────────────────────────────

const [models, setModels] = createSignal<Record<string, ModelConfig>>({});
const [selectedModelName, setSelectedModelName] = createSignal<string | null>(
  null
);

export { models, selectedModelName };

type ModelMutation =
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

// ─── Actions ─────────────────────────────────────────────────────────────────

export function selectModel(name: string | null): void {
  setSelectedModelName(name);
}

export async function loadModels(): Promise<Record<string, ModelConfig> | null> {
  try {
    const { data, error } = await api.models.all.get();
    if (error) return null;
    const body = asJson(data);
    const record = body ? (body as Record<string, ModelConfig>) : {};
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
    const result = await api.models.post({ name, config });
    const failure = failureOf(result.error);
    if (failure) {
      if (failure.status === 409) return { ok: false, error: "model already exists" };
      return { ok: false, error: edenErrorText(failure.value, "create failed") };
    }
    // The gateway answers `{ name, ...config }` — there is no nested `config`
    // key — so the body check falls through to the request payload, as before.
    const body = asJson(result.data);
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
    const result = await api.models({ name }).put(patch);
    const failure = failureOf(result.error);
    if (failure) {
      return { ok: false, error: edenErrorText(failure.value, "update failed") };
    }
    // Same as create: the PUT answer is flat, so the patch is what gets merged.
    const body = asJson(result.data);
    const current = models()[name] ?? ({} as ModelConfig);
    const model = {
      ...current,
      ...((body && body.config ? body.config : patch) as ModelConfig),
    } as ModelConfig;
    setModels((prev) => ({ ...prev, [name]: model }));
    return { ok: true, model };
  } catch {
    return { ok: false, error: "network error" };
  }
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
    const result = await (cascade
      ? api.models({ name }).delete({ query: { cascade } })
      : api.models({ name }).delete());
    const failure = failureOf(result.error);
    if (failure) {
      if (failure.status === 409) {
        return {
          ok: false,
          status: 409,
          error: edenErrorText(failure.value, "still in use"),
          referencedBy: asStringArray(asJson(failure.value)?.referencedBy) ?? [],
        };
      }
      return {
        ok: false,
        status: failure.status,
        error: edenErrorText(failure.value, "delete failed"),
      };
    }
    setModels((prev) => {
      const next = { ...prev };
      delete next[name];
      return next;
    });
    const detachedFrom = asStringArray(asJson(result.data)?.detachedFrom) ?? [];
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
    const result = await api.models.detect.post({
      provider,
      model,
      base_url: baseUrl && baseUrl !== "" ? baseUrl : null,
    });
    if (failureOf(result.error)) return { kind: null, mode: null };
    const body = asJson(result.data);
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
    const result = await api.models({ name: modelName }).put({ capabilities });
    const failure = failureOf(result.error);
    if (failure) {
      revertOne();
      return {
        ok: false,
        status: failure.status,
        error: edenErrorText(failure.value, "update failed"),
      };
    }
    return { ok: true };
  } catch {
    revertOne();
    return { ok: false, status: 0, error: "network error" };
  }
}
