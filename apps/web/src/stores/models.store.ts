import { createSignal } from "solid-js";
import type { ModelConfig } from "./agent-builder.store";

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
  Omit<ModelConfig, "api_key_name" | "base_url" | "temperature" | "request_body">
> & {
  api_key_name?: string | null;
  base_url?: string | null;
  temperature?: number | null;
  request_body?: Record<string, unknown> | null;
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

/** Returns null on success, or the server's error text. */
export async function deleteModel(name: string): Promise<string | null> {
  try {
    const res = await fetch(BASE + "/models/" + encodeURIComponent(name), {
      method: "DELETE",
    });
    const body = await readBody(res);
    if (!res.ok) return errorText(body, "delete failed");
    setModels((prev) => {
      const next = { ...prev };
      delete next[name];
      return next;
    });
    return null;
  } catch {
    return "network error";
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