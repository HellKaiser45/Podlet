import { createStore, produce } from "solid-js/store";
import { selectedAgent } from "./chatInput.store";
import { agents } from "./agent-builder.store";
import type { AgentGeneration } from "./agent-builder.store";

/** The four generation knobs an agent's defaults can carry. */
export type GenerationKey = "size" | "seconds" | "count" | "voice";

const KEYS: GenerationKey[] = ["size", "seconds", "count", "voice"];

/**
 * Per-message overrides, kept per agent id so switching agents never carries a
 * video's "seconds" into an image agent. Values are the raw strings the user
 * typed (never parsed here) so an in-progress edit round-trips untouched and an
 * empty field stays empty; the send path parses and validates them. An absent
 * key means "use the agent default"; a present empty string means "the user
 * cleared this".
 */
const [store, setStore] = createStore<
  Record<string, Partial<Record<GenerationKey, string>>>
>({});

/** The active agent's raw overrides (empty when no agent is selected). */
export function overrides(): Partial<Record<GenerationKey, string>> {
  const id = selectedAgent();
  return id ? store[id] ?? {} : {};
}

/**
 * Sets one field for the active agent. `undefined` (or reset) removes the entry
 * so the field falls back to the agent default; an empty string is kept as a
 * real "cleared" state.
 */
export function setOverride(
  key: GenerationKey,
  value: string | number | undefined,
): void {
  const id = selectedAgent();
  if (!id) return;
  setStore(
    produce((prev) => {
      const entry = prev[id] ?? (prev[id] = {});
      if (value === undefined) {
        delete entry[key];
      } else {
        entry[key] = String(value);
      }
    }),
  );
}

/** Drops every override for the active agent. */
export function clearOverrides(): void {
  const id = selectedAgent();
  if (!id) return;
  setStore(
    produce((prev) => {
      delete prev[id];
    }),
  );
}

/** The active agent's stored default for one key, as a display string. */
export function defaultValue(key: GenerationKey): string | undefined {
  const id = selectedAgent();
  const gen: AgentGeneration | null | undefined = id
    ? agents()[id]?.generation
    : undefined;
  const value = gen?.[key];
  if (value === undefined || value === null) return undefined;
  const text = String(value);
  return text === "" ? undefined : text;
}

/** True when the field has been edited away from the agent's effective default. */
export function isOverridden(key: GenerationKey): boolean {
  const current = overrides()[key];
  if (current === undefined) return false;
  return current !== (defaultValue(key) ?? "");
}

/**
 * True when at least one field is both set (non-empty) and differs from the
 * agent default — i.e. there is something worth sending this turn.
 */
export function hasOverrides(): boolean {
  return KEYS.some((key) => {
    const value = overrides()[key];
    return value !== undefined && value.trim() !== "" && isOverridden(key);
  });
}
