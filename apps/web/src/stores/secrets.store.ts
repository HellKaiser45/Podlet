import { appbase } from "@podlet/api-client";

// ─── Eden client ─────────────────────────────────────────────────────────────

/**
 * Treaty takes the server root: the `/api` segment comes from the gateway's own
 * route tree, so this is `BASE` from http.ts without the `/api` suffix.
 */
const API_ROOT = import.meta.env.VITE_API_URL ?? "http://localhost:3000";

const api = appbase(API_ROOT).api;

// ─── Helpers ─────────────────────────────────────────────────────────────────

type Json = Record<string, unknown>;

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

// ─── Actions ─────────────────────────────────────────────────────────────────

/** Map of secret name to whether the gateway has a value stored for it. */
export async function fetchSecretStatus(): Promise<Record<string, boolean>> {
  try {
    const { data, error } = await api.secrets.get();
    if (error) return {};
    const list = asJson(data)?.secrets;
    const out: Record<string, boolean> = {};
    if (!Array.isArray(list)) return out;
    for (const entry of list) {
      const rec = asJson(entry);
      if (rec && typeof rec.name === "string") {
        out[rec.name] = rec.set === true;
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
    const result = await api.secrets({ name }).put({ value });
    const failure = failureOf(result.error);
    if (failure) return edenErrorText(failure.value, "could not save key");
    return null;
  } catch {
    return "network error";
  }
}
