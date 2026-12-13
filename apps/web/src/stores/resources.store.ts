import { createSignal } from "solid-js";
import type { ResourceType } from "../components/ui/icons/resource-types";
import { agents, loadAgents, type MCPServerConfig } from "./agent-builder.store";

// ─── Base URL (same convention as agent-builder.store / models.store) ────────

const BASE = (import.meta.env.VITE_API_URL ?? "http://localhost:3000") + "/api";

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
export type McpRunning = { tools: string[] };

// ─── Helpers ─────────────────────────────────────────────────────────────────

type Json = Record<string, unknown>;

async function readJson(res: Response): Promise<Json | null> {
  try {
    const body: unknown = await res.json();
    return body !== null && typeof body === "object" ? (body as Json) : null;
  } catch {
    return null;
  }
}

function errorText(body: Json | null, fallback: string): string {
  const value = body?.error;
  return typeof value === "string" && value ? value : fallback;
}

function detachedFromOf(body: Json | null): string[] {
  return asStringArray(body?.detachedFrom) ?? [];
}

function referencedByOf(body: Json | null): string[] | undefined {
  return asStringArray(body?.referencedBy);
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((entry): entry is string => typeof entry === "string");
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

async function handleMutation(
  res: Response,
  fallback: string,
  onSuccess: (body: Json | null) => void,
): Promise<MutationResult> {
  const body = await readJson(res);
  if (!res.ok) return { ok: false, status: res.status, error: errorText(body, fallback) };
  onSuccess(body);
  return { ok: true };
}

async function handleDelete(
  res: Response,
  fallback: string,
  onSuccess: () => void,
): Promise<DeleteResult> {
  const body = await readJson(res);
  if (res.status === 409) {
    return {
      ok: false,
      status: 409,
      error: errorText(body, fallback),
      referencedBy: referencedByOf(body),
    };
  }
  if (!res.ok) return { ok: false, status: res.status, error: errorText(body, fallback) };
  onSuccess();
  return { ok: true, detachedFrom: detachedFromOf(body) };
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
    const res = await fetch(BASE + "/prompts/all");
    if (!res.ok) return;
    const raw: unknown = await res.json();
    setPrompts(asStringArray(raw) ?? []);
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
    const res = await fetch(BASE + "/prompts/" + encodeURIComponent(name));
    const body = await readJson(res);
    if (!res.ok || !body || typeof body.content !== "string") return null;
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
    const res = await fetch(BASE + "/prompts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, content }),
    });
    return await handleMutation(res, "create failed", () => {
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
    const res = await fetch(BASE + "/prompts/" + encodeURIComponent(name), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content }),
    });
    return await handleMutation(res, "update failed", () => {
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
    const res = await fetch(
      BASE + "/prompts/" + encodeURIComponent(name) + (cascade ? "?cascade=true" : ""),
      { method: "DELETE" },
    );
    const result = await handleDelete(res, "delete failed", () => {
      setPrompts((prev) => prev.filter((entry) => entry !== name));
      // Only the body that belongs to this name may be dropped.
      if (loadedPromptName === name) {
        loadedPromptName = null;
        setPromptContent(null);
      }
    });
    if (result.ok && result.detachedFrom.length > 0) void loadAgents();
    return result;
  } catch {
    return networkFailure<DeleteResult>();
  }
}

// ─── Skills ──────────────────────────────────────────────────────────────────

export async function loadSkills(): Promise<void> {
  try {
    const res = await fetch(BASE + "/skills/all");
    if (!res.ok) return;
    const raw: unknown = await res.json();
    setSkills(toSkillInfos(raw));
  } catch {
    // leave the previous list in place
  }
}

export async function readSkill(name: string): Promise<SkillDetail | null> {
  try {
    const res = await fetch(BASE + "/skills/" + encodeURIComponent(name));
    if (!res.ok) return null;
    return toSkillDetail(await readJson(res));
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
    const res = await fetch(BASE + "/skills", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    });
    return await handleMutation(res, "create failed", (body) => {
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
    const res = await fetch(BASE + "/skills/" + encodeURIComponent(name), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });
    return await handleMutation(res, "update failed", (body) => {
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
    const res = await fetch(
      BASE + "/skills/" + encodeURIComponent(name) + (cascade ? "?cascade=true" : ""),
      { method: "DELETE" },
    );
    const result = await handleDelete(res, "delete failed", () => {
      setSkills((prev) => prev.filter((entry) => entry.name !== name));
    });
    if (result.ok && result.detachedFrom.length > 0) void loadAgents();
    return result;
  } catch {
    return networkFailure<DeleteResult>();
  }
}

// ─── MCPs ────────────────────────────────────────────────────────────────────

export async function loadMcps(): Promise<void> {
  try {
    const res = await fetch(BASE + "/mcps/all");
    if (!res.ok) return;
    const raw: unknown = await res.json();
    setMcps(toMcpConfigMap(raw));
  } catch {
    // leave the previous map in place
  }
}

/** `GET /mcps/running` answers `Record<string, { tools: string[] }>`. */
export async function loadRunningMcps(): Promise<void> {
  try {
    const res = await fetch(BASE + "/mcps/running");
    if (!res.ok) return;
    const raw: unknown = await res.json();
    setRunningMcps(toRunningMap(raw));
  } catch {
    // leave the previous map in place
  }
}

export async function startMcp(name: string): Promise<MutationResult> {
  try {
    const res = await fetch(BASE + "/mcps/" + encodeURIComponent(name) + "/start", {
      method: "POST",
    });
    const result = await handleMutation(res, "start failed", () => {});
    if (result.ok) await loadRunningMcps();
    return result;
  } catch {
    return networkFailure<MutationResult>();
  }
}

export async function stopMcp(name: string): Promise<MutationResult> {
  try {
    const res = await fetch(BASE + "/mcps/" + encodeURIComponent(name) + "/stop", {
      method: "POST",
    });
    return await handleMutation(res, "stop failed", () => {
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
    const res = await fetch(BASE + "/mcps", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, config }),
    });
    return await handleMutation(res, "create failed", (body) => {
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
    const res = await fetch(BASE + "/mcps/" + encodeURIComponent(name), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });
    return await handleMutation(res, "update failed", (body) => {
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
    const res = await fetch(
      BASE + "/mcps/" + encodeURIComponent(name) + (cascade ? "?cascade=true" : ""),
      { method: "DELETE" },
    );
    const result = await handleDelete(res, "delete failed", () => {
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
    if (result.ok && result.detachedFrom.length > 0) void loadAgents();
    return result;
  } catch {
    return networkFailure<DeleteResult>();
  }
}

// ─── Usage (client-side, mirrors the gateway's system/usage.ts) ──────────────

const stripMd = (name: string): string =>
  name.endsWith(".md") ? name.slice(0, -3) : name;

/**
 * Ids of the agents that reference `name` as `type`, sorted the way the gateway
 * sorts them. Computed from the loaded agents, so it is only as fresh as the
 * agent list.
 */
export function usageOf(type: ResourceType, name: string): string[] {
  const ids: string[] = [];

  for (const [id, agent] of Object.entries(agents())) {
    let hit = false;
    switch (type) {
      case "model":
        hit = agent.model === name;
        break;
      case "prompt":
        hit =
          typeof agent.system_prompt === "string" &&
          agent.system_prompt.length > 0 &&
          stripMd(agent.system_prompt) === stripMd(name);
        break;
      case "skill":
        hit = agent.skills?.includes(name) ?? false;
        break;
      case "mcp":
        hit = agent.mcps?.includes(name) ?? false;
        break;
      case "subagent":
        hit = agent.subAgents?.includes(name) ?? false;
        break;
      default:
        return [];
    }
    if (hit) ids.push(id);
  }

  return ids.sort();
}

// ─── Exported signal getters ─────────────────────────────────────────────────

export { prompts, promptContent, promptLoading, skills, mcps, runningMcps };