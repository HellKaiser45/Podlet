import { createSignal } from "solid-js";
import { appbase } from "@podlet/api-client";
import type { ResourceType } from "../components/ui/icons/resource-types";
import { loadAgents, type MCPServerConfig } from "./agent-builder.store";
import { asStringArray } from "../utils/api/http";

// ─── Eden client ─────────────────────────────────────────────────────────────

/**
 * Treaty takes the server root: the `/api` segment comes from the gateway's own
 * route tree, so this is `BASE` from http.ts without the `/api` suffix.
 */
const API_ROOT = import.meta.env.VITE_API_URL ?? "http://localhost:3000";

const api = appbase(API_ROOT).api;

// ─── Types ───────────────────────────────────────────────────────────────────

/** The MCP server config already defined by the gateway client types. */
export type McpConfig = MCPServerConfig;

export type DeleteResult =
  | { ok: true; detachedFrom: string[] }
  | { ok: false; status: number; error: string; referencedBy?: string[] };

export type MutationResult =
  | { ok: true }
  | { ok: false; status: number; error: string };

export type SkillInfo = { name: string; description: string };

export type SkillDetail = {
  name: string;
  description: string;
  body: string;
  files: string[];
};

/** Shape of one entry of `GET /mcps/running`. */
type McpRunning = { tools: string[] };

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

function detachedFromOf(body: Json | null): string[] {
  return asStringArray(body?.detachedFrom) ?? [];
}

function referencedByOf(body: Json | null): string[] | undefined {
  return asStringArray(body?.referencedBy);
}

function toMcpConfig(value: unknown): McpConfig | null {
  if (value === null || typeof value !== "object") return null;
  const rec = value as Json;
  const env: Record<string, string> = {};
  if (rec.env !== null && typeof rec.env === "object") {
    for (const [key, val] of Object.entries(rec.env as Json)) {
      if (typeof val === "string") env[key] = val;
    }
  }
  return {
    command: typeof rec.command === "string" ? rec.command : "",
    args: asStringArray(rec.args) ?? [],
    env,
  };
}

function toMcpConfigMap(value: unknown): Record<string, McpConfig> {
  const out: Record<string, McpConfig> = {};
  if (value === null || typeof value !== "object") return out;
  for (const [name, entry] of Object.entries(value as Json)) {
    const config = toMcpConfig(entry);
    if (config) out[name] = config;
  }
  return out;
}

function toSkillInfos(value: unknown): SkillInfo[] {
  if (!Array.isArray(value)) return [];
  const out: SkillInfo[] = [];
  for (const entry of value) {
    if (entry === null || typeof entry !== "object") continue;
    const rec = entry as Json;
    if (typeof rec.name !== "string") continue;
    out.push({
      name: rec.name,
      description: typeof rec.description === "string" ? rec.description : "",
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

function toSkillDetail(value: Json | null): SkillDetail | null {
  if (!value || typeof value.name !== "string") return null;
  return {
    name: value.name,
    description: typeof value.description === "string" ? value.description : "",
    body: typeof value.body === "string" ? value.body : "",
    files: asStringArray(value.files) ?? [],
  };
}

function toRunningMap(value: unknown): Record<string, McpRunning> {
  const out: Record<string, McpRunning> = {};
  if (value === null || typeof value !== "object") return out;
  for (const [name, entry] of Object.entries(value as Json)) {
    if (entry === null || typeof entry !== "object") continue;
    const rec = entry as Json;
    out[name] = { tools: asStringArray(rec.tools) ?? [] };
  }
  return out;
}

function handleMutation(
  result: EdenResult,
  fallback: string,
  onSuccess: (body: Json | null) => void,
): MutationResult {
  const failure = failureOf(result.error);
  if (failure) {
    return { ok: false, status: failure.status, error: edenErrorText(failure.value, fallback) };
  }
  onSuccess(asJson(result.data));
  return { ok: true };
}

function handleDelete(
  result: EdenResult,
  fallback: string,
  onSuccess: () => void,
): DeleteResult {
  const failure = failureOf(result.error);
  if (failure) {
    const body = asJson(failure.value);
    if (failure.status === 409) {
      return {
        ok: false,
        status: 409,
        error: edenErrorText(failure.value, fallback),
        referencedBy: referencedByOf(body),
      };
    }
    return { ok: false, status: failure.status, error: edenErrorText(failure.value, fallback) };
  }
  onSuccess();
  return { ok: true, detachedFrom: detachedFromOf(asJson(result.data)) };
}

function networkFailure<T extends MutationResult | DeleteResult>(status = 0): T {
  return { ok: false, status, error: "network error" } as T;
}

// ─── Signals ─────────────────────────────────────────────────────────────────

const [prompts, setPrompts] = createSignal<string[]>([]);
const [promptContent, setPromptContent] = createSignal<string | null>(null);
const [promptLoading, setPromptLoading] = createSignal<boolean>(false);

/** Sequence token: only the latest `loadPrompt` response may be stored. */
let promptRequestSeq = 0;
/** Name of the prompt `promptContent` belongs to, or null. */
let loadedPromptName: string | null = null;

const [skills, setSkills] = createSignal<SkillInfo[]>([]);

const [mcps, setMcps] = createSignal<Record<string, McpConfig>>({});
const [runningMcps, setRunningMcps] = createSignal<Record<string, McpRunning>>({});

// ─── System prompts ──────────────────────────────────────────────────────────

/** Names exactly as `GET /prompts/all` returns them (they carry the `.md` suffix). */
export async function loadPrompts(): Promise<void> {
  try {
    const { data, error } = await api.prompts.all.get();
    if (error) return;
    setPrompts(asStringArray(data) ?? []);
  } catch {
    // leave the previous list in place
  }
}

/** Loads one prompt body into `promptContent`; null on any error. */
export async function loadPrompt(name: string): Promise<string | null> {
  // A stale body may never be shown under another name: clear it up front and
  // only store the answer of the most recent request.
  const seq = ++promptRequestSeq;
  loadedPromptName = null;
  setPromptContent(null);
  setPromptLoading(true);
  try {
    const { data, error } = await api.prompts({ name }).get();
    if (error) return null;
    const body = asJson(data);
    if (!body || typeof body.content !== "string") return null;
    if (seq !== promptRequestSeq) return null;
    loadedPromptName = name;
    setPromptContent(body.content);
    return body.content;
  } catch {
    return null;
  } finally {
    if (seq === promptRequestSeq) setPromptLoading(false);
  }
}

export async function createPrompt(
  name: string,
  content: string,
): Promise<MutationResult> {
  try {
    const result = await api.prompts.post({ name, content });
    return handleMutation(result, "create failed", () => {
      // The gateway appends `.md` when the name has none, and the list carries it.
      const stored = name.endsWith(".md") ? name : name + ".md";
      setPrompts((prev) =>
        prev.includes(stored) ? prev : [...prev, stored].sort((a, b) => a.localeCompare(b)),
      );
    });
  } catch {
    return networkFailure<MutationResult>();
  }
}

export async function updatePrompt(
  name: string,
  content: string,
): Promise<MutationResult> {
  try {
    const result = await api.prompts({ name }).put({ content });
    return handleMutation(result, "update failed", () => {
      setPrompts((prev) => (prev.includes(name) ? prev : [...prev, name]));
    });
  } catch {
    return networkFailure<MutationResult>();
  }
}

export async function deletePrompt(
  name: string,
  cascade = false,
): Promise<DeleteResult> {
  try {
    const result = await (cascade
      ? api.prompts({ name }).delete({ query: { cascade } })
      : api.prompts({ name }).delete());
    const deleted = handleDelete(result, "delete failed", () => {
      setPrompts((prev) => prev.filter((entry) => entry !== name));
      // Only the body that belongs to this name may be dropped.
      if (loadedPromptName === name) {
        loadedPromptName = null;
        setPromptContent(null);
      }
    });
    if (deleted.ok && deleted.detachedFrom.length > 0) void loadAgents();
    return deleted;
  } catch {
    return networkFailure<DeleteResult>();
  }
}

// ─── Skills ──────────────────────────────────────────────────────────────────

export async function loadSkills(): Promise<void> {
  try {
    const { data, error } = await api.skills.all.get();
    if (error) return;
    setSkills(toSkillInfos(data));
  } catch {
    // leave the previous list in place
  }
}

export async function readSkill(name: string): Promise<SkillDetail | null> {
  try {
    const { data, error } = await api.skills({ name }).get();
    if (error) return null;
    return toSkillDetail(asJson(data));
  } catch {
    return null;
  }
}

export async function createSkill(input: {
  name: string;
  description: string;
  body: string;
}): Promise<MutationResult> {
  try {
    const result = await api.skills.post(input);
    return handleMutation(result, "create failed", (body) => {
      const detail = toSkillDetail(body);
      const info: SkillInfo = {
        name: detail?.name ?? input.name,
        description: detail?.description ?? input.description,
      };
      setSkills((prev) =>
        [...prev.filter((entry) => entry.name !== info.name), info].sort((a, b) =>
          a.name.localeCompare(b.name),
        ),
      );
    });
  } catch {
    return networkFailure<MutationResult>();
  }
}

export async function updateSkill(
  name: string,
  patch: { description?: string; body?: string },
): Promise<MutationResult> {
  try {
    const result = await api.skills({ name }).put(patch);
    return handleMutation(result, "update failed", (body) => {
      const detail = toSkillDetail(body);
      if (!detail) return;
      setSkills((prev) =>
        prev
          .map((entry) =>
            entry.name === name
              ? { name: entry.name, description: detail.description }
              : entry,
          )
          .sort((a, b) => a.name.localeCompare(b.name)),
      );
    });
  } catch {
    return networkFailure<MutationResult>();
  }
}

export async function deleteSkill(
  name: string,
  cascade = false,
): Promise<DeleteResult> {
  try {
    const result = await (cascade
      ? api.skills({ name }).delete({ query: { cascade } })
      : api.skills({ name }).delete());
    const deleted = handleDelete(result, "delete failed", () => {
      setSkills((prev) => prev.filter((entry) => entry.name !== name));
    });
    if (deleted.ok && deleted.detachedFrom.length > 0) void loadAgents();
    return deleted;
  } catch {
    return networkFailure<DeleteResult>();
  }
}

// ─── MCPs ────────────────────────────────────────────────────────────────────

export async function loadMcps(): Promise<void> {
  try {
    const { data, error } = await api.mcps.all.get();
    if (error) return;
    setMcps(toMcpConfigMap(data));
  } catch {
    // leave the previous map in place
  }
}

/** `GET /mcps/running` answers `Record<string, { tools: string[] }>`. */
export async function loadRunningMcps(): Promise<void> {
  try {
    const { data, error } = await api.mcps.running.get();
    if (error) return;
    setRunningMcps(toRunningMap(data));
  } catch {
    // leave the previous map in place
  }
}

export async function startMcp(name: string): Promise<MutationResult> {
  try {
    const result = await api.mcps({ name }).start.post();
    const started = handleMutation(result, "start failed", () => {});
    if (started.ok) await loadRunningMcps();
    return started;
  } catch {
    return networkFailure<MutationResult>();
  }
}

export async function stopMcp(name: string): Promise<MutationResult> {
  try {
    const result = await api.mcps({ name }).stop.post();
    return handleMutation(result, "stop failed", () => {
      setRunningMcps((prev) => {
        const next = { ...prev };
        delete next[name];
        return next;
      });
    });
  } catch {
    return networkFailure<MutationResult>();
  }
}

export async function createMcp(
  name: string,
  config: McpConfig,
): Promise<MutationResult> {
  try {
    const result = await api.mcps.post({ name, config });
    return handleMutation(result, "create failed", (body) => {
      setMcps((prev) => ({ ...prev, [name]: toMcpConfig(body) ?? config }));
    });
  } catch {
    return networkFailure<MutationResult>();
  }
}

export async function updateMcp(
  name: string,
  patch: Partial<McpConfig>,
): Promise<MutationResult> {
  try {
    const result = await api.mcps({ name }).put(patch);
    return handleMutation(result, "update failed", (body) => {
      setMcps((prev) => {
        const current = prev[name] ?? { command: "", args: [], env: {} };
        const merged: McpConfig = {
          command: patch.command ?? current.command,
          args: patch.args ?? current.args,
          env: patch.env ?? current.env,
        };
        return { ...prev, [name]: toMcpConfig(body) ?? merged };
      });
    });
  } catch {
    return networkFailure<MutationResult>();
  }
}

export async function deleteMcp(
  name: string,
  cascade = false,
): Promise<DeleteResult> {
  try {
    const result = await (cascade
      ? api.mcps({ name }).delete({ query: { cascade } })
      : api.mcps({ name }).delete());
    const deleted = handleDelete(result, "delete failed", () => {
      setMcps((prev) => {
        const next = { ...prev };
        delete next[name];
        return next;
      });
      setRunningMcps((prev) => {
        const next = { ...prev };
        delete next[name];
        return next;
      });
    });
    if (deleted.ok && deleted.detachedFrom.length > 0) void loadAgents();
    return deleted;
  } catch {
    return networkFailure<DeleteResult>();
  }
}

// ─── Usage (single source: the gateway's system/usage.ts) ────────────────────

/** `subagent` on the client is `agent` in the gateway's ReferenceType. */
type UsageKind = "model" | "mcp" | "skill" | "prompt" | "agent";

const usageKindOf = (kind: ResourceType): UsageKind =>
  kind === "subagent" ? "agent" : kind;

const usageKey = (kind: ResourceType, name: string): string => `${kind}:${name}`;

/**
 * Agent ids per resource, keyed by `<kind>:<name>`, as answered by
 * `GET /resources/usage/:kind/:name`. The gateway decides what counts as a
 * reference; nothing here re-derives it from the loaded agents.
 */
const [usage, setUsage] = createSignal<Record<string, string[]>>({});

/** Stores the usage of every name in `names` for `kind`; keeps the old entries on error. */
export async function loadUsage(kind: ResourceType, names: string[]): Promise<void> {
  const targets = [...new Set(names.filter((name) => name.length > 0))];
  if (targets.length === 0) return;

  const answers = await Promise.all(
    targets.map(async (name) => {
      try {
        const { data, error } = await api.resources
          .usage({ kind: usageKindOf(kind) })({ name })
          .get();
        if (error) return null;
        return [usageKey(kind, name), asStringArray(asJson(data)?.referencedBy) ?? []] as const;
      } catch {
        return null;
      }
    }),
  );

  setUsage((prev) => {
    const next = { ...prev };
    for (const answer of answers) {
      if (answer !== null) next[answer[0]] = answer[1];
    }
    return next;
  });
}

/** Ids of the agents that reference `name` as `kind`, as last loaded. */
export function usedBy(kind: ResourceType, name: string): string[] {
  return usage()[usageKey(kind, name)] ?? [];
}

/** How many agents reference `name` as `kind`. */
export function usedByCount(kind: ResourceType, name: string): number {
  return usedBy(kind, name).length;
}

// ─── Exported signal getters ─────────────────────────────────────────────────

export { prompts, promptContent, promptLoading, skills, mcps, runningMcps };
