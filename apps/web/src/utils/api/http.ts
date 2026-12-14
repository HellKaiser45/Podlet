// ─── Shared HTTP plumbing for the web API stores ────────────────────────────

/** API base URL: `VITE_API_URL` (or the local gateway) plus the `/api` prefix. */
export const BASE = (import.meta.env.VITE_API_URL ?? "http://localhost:3000") + "/api";

// ─── Helpers ─────────────────────────────────────────────────────────────────

type Json = Record<string, unknown>;

export async function readJson(res: Response): Promise<Json | null> {
  try {
    const body: unknown = await res.json();
    return body !== null && typeof body === "object" ? (body as Json) : null;
  } catch {
    return null;
  }
}

export function errorText(body: Json | null, fallback: string): string {
  const value = body?.error;
  return typeof value === "string" && value ? value : fallback;
}

export function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((entry): entry is string => typeof entry === "string");
}
