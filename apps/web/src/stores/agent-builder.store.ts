import { createSignal } from "solid-js";

// ─── Types ───────────────────────────────────────────────────────────────────

export type AgentThinking = 'default' | 'none' | 'low' | 'medium' | 'high';

export interface Agent {
  agentId: string;
  agentDescription: string;
  model: string;
  system_prompt: string;
  mcps: string[];
  skills: string[];
  subAgents: string[];
  thinking?: AgentThinking;
  /** Provider-executed tools (web_search, …) by name; missing means ON. */
  provider_tools?: Record<string, boolean>;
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
  /** Tools the provider runs itself, declared on the model. */
  provider_tools?: string[];
}

export interface MCPServerConfig {
  command: string;
  args: string[];
  env: Record<string, string>;
}

export interface SkillInfo {
  name: string;
  description: string;
}

// ─── Base URL ─────────────────────────────────────────────────────────────────

const BASE = (import.meta.env.VITE_API_URL ?? "http://localhost:3000") + "/api";

// ─── API Functions ────────────────────────────────────────────────────────────

async function fetchAgents(): Promise<Record<string, Agent>> {
  try {
    const res = await fetch(BASE + "/agents/all");
    return await res.json();
  } catch {
    return {};
  }
}

async function fetchModels(): Promise<Record<string, ModelConfig>> {
  try {
    const res = await fetch(BASE + "/models/all");
    return await res.json();
  } catch {
    return {};
  }
}

async function fetchMcps(): Promise<Record<string, MCPServerConfig>> {
  try {
    const res = await fetch(BASE + "/mcps/all");
    return await res.json();
  } catch {
    return {};
  }
}

async function fetchSkills(): Promise<SkillInfo[]> {
  try {
    const res = await fetch(BASE + "/skills/all");
    const data = await res.json();
    // Backend may return a Record<string, SkillInfo> or SkillInfo[]
    if (Array.isArray(data)) return data;
    if (data && typeof data === "object") return Object.values(data) as SkillInfo[];
    return [];
  } catch {
    return [];
  }
}

async function fetchPrompts(): Promise<string[]> {
  try {
    const res = await fetch(BASE + "/prompts/all");
    return await res.json();
  } catch {
    return [];
  }
}

async function _createAgentApi(agent: Agent): Promise<boolean> {
  try {
    const res = await fetch(BASE + "/agents", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(agent),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function updateAgent(
  agentId: string,
  patch: Partial<Agent>
): Promise<boolean> {
  try {
    const res = await fetch(BASE + "/agents/" + encodeURIComponent(agentId), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function deleteAgent(agentId: string): Promise<boolean> {
  try {
    const res = await fetch(BASE + "/agents/" + encodeURIComponent(agentId), {
      method: "DELETE",
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function fetchPromptContent(name: string): Promise<string> {
  try {
    const res = await fetch(BASE + "/prompts/" + encodeURIComponent(name));
    const json = await res.json();
    return json.content;
  } catch {
    return "";
  }
}

async function createPromptApi(name: string, content: string): Promise<boolean> {
  try {
    const res = await fetch(BASE + "/prompts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, content }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function updatePromptApi(name: string, content: string): Promise<boolean> {
  try {
    const res = await fetch(BASE + "/prompts/" + encodeURIComponent(name), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function deletePromptApi(name: string): Promise<boolean> {
  try {
    const res = await fetch(BASE + "/prompts/" + encodeURIComponent(name), {
      method: "DELETE",
    });
    return res.ok;
  } catch {
    return false;
  }
}

// ─── Signals ─────────────────────────────────────────────────────────────────

const [agents, setAgents] = createSignal<Record<string, Agent>>({});
const [models, setModels] = createSignal<Record<string, ModelConfig>>({});
const [mcps, setMcps] = createSignal<Record<string, MCPServerConfig>>({});
const [skills, setSkills] = createSignal<SkillInfo[]>([]);
const [prompts, setPrompts] = createSignal<string[]>([]);
const [selectedAgentId, setSelectedAgentId] = createSignal<string | null>(null);
const [pendingDelete, setPendingDelete] = createSignal(false);
const [saveStatus, setSaveStatus] = createSignal<
  "IDLE" | "SAVING" | "SAVED" | "ERROR"
>("IDLE");

const [promptContent, setPromptContent] = createSignal<string>("");
const [promptLoading, setPromptLoading] = createSignal<boolean>(false);
const [promptMode, setPromptMode] = createSignal<
  "closed" | "viewing" | "editing" | "creating"
>("closed");
const [promptSaving, setPromptSaving] = createSignal<boolean>(false);

// ─── Derived Signals ─────────────────────────────────────────────────────────

export function selectedAgent(): Agent | undefined {
  return agents()[selectedAgentId() ?? ""];
}

export function otherAgents(): Agent[] {
  const sel = selectedAgentId();
  return Object.values(agents()).filter((a) => a.agentId !== sel);
}

/**
 * The full tool map the gateway should see: every provider tool the model
 * declares, with the agent's explicit choice where it has one. A declared tool
 * defaults to ON, so a fresh agent gets the provider tools its model can run.
 */
export function effectiveProviderTools(
  agent: Agent | undefined,
  modelConfig: ModelConfig | undefined
): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const tool of modelConfig?.provider_tools ?? []) {
    out[tool] = agent?.provider_tools?.[tool] ?? true;
  }
  return out;
}

/** The stored capability object, or all-false when the model declares none. */
export function modelInputs(
  config: ModelConfig | undefined
): ModelCapabilities {
  return {
    image: config?.capabilities?.image ?? false,
    video: config?.capabilities?.video ?? false,
    audio: config?.capabilities?.audio ?? false,
    file: config?.capabilities?.file ?? false,
  };
}

// ─── Actions ─────────────────────────────────────────────────────────────────

let debounceTimer: ReturnType<typeof setTimeout> | null = null;

export async function loadAll(): Promise<void> {
  const [a, m, c, s, p] = await Promise.all([
    fetchAgents(),
    fetchModels(),
    fetchMcps(),
    fetchSkills(),
    fetchPrompts(),
  ]);
  setAgents(a);
  setModels(m);
  setMcps(c);
  setSkills(s);
  setPrompts(p);
}

export function selectAgent(id: string | null): void {
  setSelectedAgentId(id);
  setPendingDelete(false);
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

/**
 * Flips one provider tool and persists the FULL effective map: an absent entry
 * means "default ON" to the gateway, so sending only the flipped key would make
 * every other tool silently unset on reload.
 */
export async function toggleProviderTools(name: string): Promise<void> {
  const agent = selectedAgent();
  if (!agent) return;

  const effective = effectiveProviderTools(agent, models()[agent.model]);
  effective[name] = !(effective[name] ?? true);
  await updateAgentField({ provider_tools: effective });
}

/**
 * Flips one input capability on the model itself. The gateway requires the full
 * four-key object, so the whole map is rebuilt from what is stored.
 */
export async function setModelCapability(
  modelName: string,
  flag: keyof ModelCapabilities,
  value: boolean
): Promise<void> {
  const previous = models();
  const config = previous[modelName];
  if (!config) return;

  const capabilities: ModelCapabilities = {
    ...modelInputs(config),
    [flag]: value,
  };

  setModels((prev) => ({
    ...prev,
    [modelName]: { ...prev[modelName], capabilities },
  }));

  setSaveStatus("SAVING");
  try {
    const res = await fetch(BASE + "/models/" + encodeURIComponent(modelName), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ capabilities }),
    });
    if (!res.ok) {
      setModels(previous);
      setSaveStatus("ERROR");
      return;
    }
    setSaveStatus("SAVED");
  } catch {
    setModels(previous);
    setSaveStatus("ERROR");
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
}

export async function executeDelete(): Promise<void> {
  const id = selectedAgentId();
  if (!id) return;
  const ok = await deleteAgent(id);
  if (ok) {
    setAgents((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setSelectedAgentId(null);
    setPendingDelete(false);
  }
}

export async function initiateChat(agentId: string): Promise<void> {
  const { setSelectedAgent } = await import("./chatInput.store");
  setSelectedAgent(agentId);
}

export async function viewPrompt(name: string): Promise<void> {
  setPromptLoading(true);
  setPromptMode("viewing");
  const content = await fetchPromptContent(name);
  setPromptContent(content);
  setPromptLoading(false);
}

export function editPrompt(): void {
  setPromptMode("editing");
}

export async function savePromptContent(
  name: string,
  content: string
): Promise<void> {
  setPromptSaving(true);
  await updatePromptApi(name, content);
  setPromptContent(content);
  setPromptMode("viewing");
  setPromptSaving(false);
}

export async function createNewPrompt(
  name: string,
  content: string
): Promise<void> {
  setPromptSaving(true);
  const filename = name.endsWith(".md") ? name : name + ".md";
  await createPromptApi(filename, content);
  const refreshed = await fetchPrompts();
  setPrompts(refreshed);
  await updateAgentField({ system_prompt: filename });
  setPromptContent(content);
  setPromptMode("viewing");
  setPromptSaving(false);
}

export async function deletePromptAndClear(name: string): Promise<void> {
  await deletePromptApi(name);
  const agent = selectedAgent();
  if (agent && agent.system_prompt === name) {
    await updateAgentField({ system_prompt: "" });
  }
  const refreshed = await fetchPrompts();
  setPrompts(refreshed);
  setPromptMode("closed");
  setPromptContent("");
}

export function equipPrompt(name: string): void {
  updateAgentField({ system_prompt: name });
}

export function closePrompt(): void {
  setPromptMode("closed");
  setPromptContent("");
}

export function startCreatePrompt(): void {
  setPromptMode("creating");
  setPromptContent("");
}

// ─── Exported Signal Getters ─────────────────────────────────────────────────

export {
  agents,
  models,
  mcps,
  skills,
  prompts,
  selectedAgentId,
  pendingDelete,
  saveStatus,
  promptContent,
  promptLoading,
  promptMode,
  promptSaving,
};
