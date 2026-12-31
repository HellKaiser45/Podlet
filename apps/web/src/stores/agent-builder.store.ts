import { createSignal } from "solid-js";
import { loadMcps, loadPrompts, loadSkills } from "./resources.store";
import { loadModels } from "./models.store";
import { api } from "../utils/api/share.api";
import { edenErrorText, failureOf } from "../utils/api/http";
import type { McpServerConfig } from "@podlet/types";

// ─── Types ───────────────────────────────────────────────────────────────────

export type AgentThinking = 'default' | 'none' | 'low' | 'medium' | 'high';

/** What a model produces. Absent means a chat model. */
export type ModelKind = 'image' | 'video' | 'speech';

/** Optional generation options on an agent bound to a generator model. */
export interface AgentGeneration {
  size?: string;
  /** Clip length in whole seconds. */
  seconds?: number;
  /** Images rendered per message (image agents only). */
  count?: number;
  voice?: string;
}

export interface Agent {
  agentId: string;
  agentDescription: string;
  model: string;
  system_prompt: string;
  mcps: string[];
  skills: string[];
  subAgents: string[];
  thinking?: AgentThinking;
  /** `null` clears the stored object on update. */
  generation?: AgentGeneration | null;
}

export interface ModelCapabilities {
  image: boolean;
  video: boolean;
  audio: boolean;
  file: boolean;
}

export interface ModelConfig {
  provider: string;
  model: string;
  api_key_name?: string;
  temperature?: number;
  base_url?: string;
  capabilities?: ModelCapabilities;
  /** Extra JSON merged into every request body for this model. */
  request_body?: Record<string, unknown>;
  /** Present only for generator models; absent means a chat model. */
  kind?: ModelKind;
}

/** Canonical MCP server config, defined once in @podlet/types. */
export type MCPServerConfig = McpServerConfig;

export interface SkillInfo {
  name: string;
  description: string;
}

// ─── API Functions ────────────────────────────────────────────────────────────

const AGENT_STRING_FIELDS = ["agentId", "model", "system_prompt"] as const;
const AGENT_LIST_FIELDS = ["mcps", "skills", "subAgents"] as const;

/**
 * Eden types the body as whatever the route declares, so the map is only
 * trusted once every entry carries the fields the store reads off it.
 */
function isAgentMap(value: unknown): value is Record<string, Agent> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  return Object.values(value).every((entry) => {
    if (entry === null || typeof entry !== "object") return false;
    const candidate = entry as Record<keyof Agent, unknown>;
    return (
      AGENT_STRING_FIELDS.every((key) => typeof candidate[key] === "string") &&
      AGENT_LIST_FIELDS.every((key) => Array.isArray(candidate[key]))
    );
  });
}

async function fetchAgents(): Promise<Record<string, Agent>> {
  try {
    const { data, error } = await api.agents.all.get();
    if (error) return {};
    return isAgentMap(data) ? data : {};
  } catch {
    return {};
  }
}

async function _createAgentApi(agent: Agent): Promise<boolean> {
  try {
    const { error } = await api.agents.post({
      agentId: agent.agentId,
      agentDescription: agent.agentDescription,
      model: agent.model,
      system_prompt: agent.system_prompt,
      mcps: agent.mcps,
      skills: agent.skills,
      subAgents: agent.subAgents,
      // `generation` is not accepted on create (the schema is not nullable there).
      ...(agent.thinking ? { thinking: agent.thinking } : {}),
    });
    return !error;
  } catch {
    return false;
  }
}

async function updateAgent(
  agentId: string,
  patch: Partial<Agent>
): Promise<boolean> {
  try {
    const { error } = await api.agents({ agentId }).put(patch);
    return !error;
  } catch {
    return false;
  }
}

async function deleteAgent(
  agentId: string
): Promise<{ ok: boolean; message?: string }> {
  try {
    const { error } = await api.agents({ agentId }).delete();
    const failure = failureOf(error);
    if (!failure) return { ok: true };
    return {
      ok: false,
      message: edenErrorText(failure.value, `Delete failed (HTTP ${failure.status})`),
    };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
}

// ─── Signals ─────────────────────────────────────────────────────────────────

const [agents, setAgents] = createSignal<Record<string, Agent>>({});
const [selectedAgentId, setSelectedAgentId] = createSignal<string | null>(null);
const [pendingDelete, setPendingDelete] = createSignal(false);
const [deleteError, setDeleteError] = createSignal<string | null>(null);
const [saveStatus, setSaveStatus] = createSignal<
  "IDLE" | "SAVING" | "SAVED" | "ERROR"
>("IDLE");

// ─── Derived Signals ─────────────────────────────────────────────────────────

export function selectedAgent(): Agent | undefined {
  return agents()[selectedAgentId() ?? ""];
}

export function otherAgents(): Agent[] {
  const sel = selectedAgentId();
  return Object.values(agents()).filter((a) => a.agentId !== sel);
}

// ─── Actions ─────────────────────────────────────────────────────────────────

let debounceTimer: ReturnType<typeof setTimeout> | null = null;

/** Reloads only the agents; the resource stores are left untouched. */
export async function loadAgents(): Promise<void> {
  const a = await fetchAgents();
  setAgents(a);
}

/**
 * Agents, plus the resources the agent editor reads (models, MCPs, skills and
 * system prompts). The resources themselves live in the resources and models
 * stores.
 */
export async function loadAll(): Promise<void> {
  await loadAgents();
  await Promise.all([loadModels(), loadMcps(), loadSkills(), loadPrompts()]);
}

export function selectAgent(id: string | null): void {
  setSelectedAgentId(id);
  setPendingDelete(false);
  setDeleteError(null);
}

export async function createNewAgent(): Promise<Agent | null> {
  const existing = agents();
  let agentId = "new-agent";
  let n = 2;
  while (existing[agentId]) {
    agentId = `new-agent-${n}`;
    n++;
  }
  const agent: Agent = {
    agentId,
    agentDescription: "",
    model: "",
    system_prompt: "",
    mcps: [],
    skills: [],
    subAgents: [],
  };
  const ok = await _createAgentApi(agent);
  if (ok) {
    setAgents((prev) => ({ ...prev, [agent.agentId]: agent }));
    setSelectedAgentId(agent.agentId);
    return agent;
  }
  setSaveStatus("ERROR");
  return null;
}

export async function updateAgentField(
  patch: Partial<Agent>
): Promise<void> {
  const id = selectedAgentId();
  if (!id) return;

  const current = agents()[id];
  if (!current) return;

  const merged = { ...current, ...patch };
  setAgents((prev) => ({ ...prev, [id]: merged }));

  const debouncedFields: (keyof Agent)[] = ["system_prompt", "agentDescription"];
  const hasDebouncedField = debouncedFields.some((k) => k in patch);

  const doSave = async () => {
    setSaveStatus("SAVING");
    const ok = await updateAgent(id, patch);
    setSaveStatus(ok ? "SAVED" : "ERROR");
  };

  if (hasDebouncedField) {
    if (debounceTimer !== null) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      doSave();
    }, 500);
  } else {
    await doSave();
  }
}

export async function renameAgent(newAgentId: string): Promise<boolean> {
  const id = selectedAgentId();
  if (!id) return false;
  const trimmed = newAgentId.trim();
  if (!trimmed) return false;
  if (trimmed === id) return true;

  if (debounceTimer !== null) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }

  setSaveStatus("SAVING");
  const ok = await updateAgent(id, {
    agentId: trimmed,
    agentDescription: agents()[id]?.agentDescription,
  });
  if (!ok) {
    setSaveStatus("ERROR");
    return false;
  }

  setAgents((prev) => {
    const next: Record<string, Agent> = {};
    for (const [key, value] of Object.entries(prev)) {
      if (key === id) {
        next[trimmed] = { ...value, agentId: trimmed };
      } else {
        const subAgents = value.subAgents;
        next[key] =
          subAgents && subAgents.includes(id)
            ? { ...value, subAgents: subAgents.map((s) => (s === id ? trimmed : s)) }
            : value;
      }
    }
    return next;
  });
  if (selectedAgentId() === id) {
    setSelectedAgentId(trimmed);
  }

  const { selectedAgent: chatAgent, setSelectedAgent: setChatAgent } =
    await import("./chatInput.store");
  if (chatAgent() === id) {
    setChatAgent(trimmed);
  }

  setSaveStatus("SAVED");
  return true;
}

export function confirmDelete(): void {
  setPendingDelete(true);
}

export function cancelDelete(): void {
  setPendingDelete(false);
  setDeleteError(null);
}

export async function executeDelete(): Promise<void> {
  const id = selectedAgentId();
  if (!id) return;
  const result = await deleteAgent(id);
  if (result.ok) {
    setDeleteError(null);
    setAgents((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setSelectedAgentId(null);
    setPendingDelete(false);
  } else {
    setDeleteError(result.message ?? "Delete failed");
  }
}

export async function initiateChat(agentId: string): Promise<void> {
  const { setSelectedAgent } = await import("./chatInput.store");
  setSelectedAgent(agentId);
}

// ─── Exported Signal Getters ─────────────────────────────────────────────────

export {
  agents,
  selectedAgentId,
  pendingDelete,
  deleteError,
  saveStatus,
  setSaveStatus,
};