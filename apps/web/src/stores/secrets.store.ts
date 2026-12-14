import { api } from "../utils/api/share.api";
import { asJson, edenErrorText, failureOf } from "../utils/api/http";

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
