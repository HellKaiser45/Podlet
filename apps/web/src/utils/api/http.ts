// ─── Shared HTTP plumbing for the web API stores ────────────────────────────

// ─── Helpers ─────────────────────────────────────────────────────────────────

export function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((entry): entry is string => typeof entry === "string");
}

export type Json = Record<string, unknown>;

/** The Eden envelope every converted call unwraps: `data` on success, `error` ({ status, value }) otherwise. */
export type EdenResult = { data: unknown; error: unknown; status: number };

export function asJson(value: unknown): Json | null {
  return value !== null && typeof value === "object" ? (value as Json) : null;
}

/** `{ status, value }` of a failed Eden call, or null when it succeeded. */
export function failureOf(error: unknown): { status: number; value: unknown } | null {
  if (error === null || error === undefined) return null;
  if (typeof error !== "object") return { status: 0, value: error };
  const rec = error as Json;
  return { status: typeof rec.status === "number" ? rec.status : 0, value: rec.value };
}

/** The server's error message, or `fallback` when it carries none. */
export function edenErrorText(value: unknown, fallback: string): string {
  const message = asJson(value)?.error;
  return typeof message === "string" && message ? message : fallback;
}
