import { createSignal } from "solid-js";
import type { ResourceType } from "../components/ui/icons/resource-types";
import { loadAgents, type MCPServerConfig } from "./agent-builder.store";
import { api } from "../utils/api/share.api";
import {
  asJson,
  asStringArray,
  edenErrorText,
  failureOf,
  type EdenResult,
  type Json,
} from "../utils/api/http";

// ─── Types ───────────────────────────────────────────────────────────────────

/**
 * The MCP server config already defined by the gateway client types: either the
 * stdio member (`command`) or the remote member (`url`), never both.
 */
export type McpConfig = MCPServerConfig;

/** The remote member of the union: an endpoint reached over http/sse. */
export type RemoteMcpConfig = Extract<McpConfig, { url: string }>;

export type DeleteResult =
  | { ok: true; detachedFrom: string[] }
  | { ok: false; status: number; error: string; referencedBy?: string[] };

export type MutationResult =
  | { ok: true }
  | {
      ok: false;
      status: number;
      error: string;
      /**
       * Set only by `startMcp`: the gateway answered 401 + `needsAuth: true`
       * because the server wants an OAuth authorization before it will run.
       */
      needsAuth?: boolean;
    };

/**
 * `POST /mcps/:name/auth`. Either the flow finished on its own
 * (`{ ok: true }`, no `authorizeUrl`) or the browser has to visit
 * `authorizeUrl` — opening it is the caller's job, never the store's.
 */
export type AuthorizeResult =
  | { ok: true; authorizeUrl?: string }
  | { ok: false; status: number; error: string };

export type SkillInfo = { name: string; description: string };

export type SkillDetail = {
  name: string;
  description: string;
  body: string;
  files: string[];
};

/** Transport of one running server, as `GET /mcps/running` reports it. */
export type McpRunningKind = "stdio" | "http" | "sse";

/**
 * How many of each non-tool surface a running server advertises, as the gateway
 * counts them off its instance. Every value is a number, 0 included.
 */
export type McpCounts = {
  resources: number;
  resourceTemplates: number;
  prompts: number;
};

/** One concrete resource a server listed at connect time. */
export type McpResource = {
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
};

/** One resource template: `uriTemplate` holds the RFC 6570 pattern. */
export type McpResourceTemplate = {
  uriTemplate: string;
  name: string;
  description?: string;
  mimeType?: string;
};

/** One argument a prompt accepts. */
export type McpPromptArgument = {
  name: string;
  description?: string;
  required?: boolean;
};

/** One prompt a server listed at connect time. */
export type McpPrompt = {
  name: string;
  description?: string;
  arguments?: McpPromptArgument[];
};

/** `GET /mcps/:name/resources` of one running server: its three non-tool surfaces. */
export type McpServerResources = {
  resources: McpResource[];
  resourceTemplates: McpResourceTemplate[];
  prompts: McpPrompt[];
};

/** Shape of one entry of `GET /mcps/running`. */
export type McpRunning = {
  tools: string[];
  /** Absent means stdio, the transport every server used before remotes existed. */
  kind: McpRunningKind;
  /** The endpoint of a remote server; absent for a stdio one. */
  url?: string;
  /**
   * The gateway's own answer to "is an OAuth token stored for this server?".
   * It is false for a server that has no OAuth at all (a stdio one, or a remote
   * one authenticated by headers) as well as for one whose token is missing.
   */
  authed: boolean;
  /** The counts of the surfaces the server advertised at connect time. */
  counts: McpCounts;
};

// ─── Helpers ─────────────────────────────────────────────────────────────────

function detachedFromOf(body: Json | null): string[] {
  return asStringArray(body?.detachedFrom) ?? [];
}

function referencedByOf(body: Json | null): string[] | undefined {
  return asStringArray(body?.referencedBy);
}

/** A string-valued record (an `env` or a `headers` map); unknown values are dropped. */
function toStringRecord(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (value === null || typeof value !== "object") return out;
  for (const [key, val] of Object.entries(value as Json)) {
    // Verbatim: a `${SECRET}` placeholder is what the API returns and what has
    // to round-trip — resolving it is the gateway's job, never the store's.
    if (typeof val === "string") out[key] = val;
  }
  return out;
}

/** `type` decides the remote transport; anything else means the default (`sse`). */
function remoteKindOf(value: unknown): RemoteMcpConfig["type"] {
  return value === "http" || value === "sse" ? value : undefined;
}

/**
 * One stored MCP entry of the union `GET /mcps/all` answers.
 *
 * A string `command` means the stdio member, a string `url` the remote one, and
 * anything else is malformed and dropped (null) rather than invented.
 */
export function toMcpConfig(value: unknown): McpConfig | null {
  if (value === null || typeof value !== "object") return null;
  const rec = value as Json;
  if (typeof rec.command === "string") {
    return {
      command: rec.command,
      args: asStringArray(rec.args) ?? [],
      env: toStringRecord(rec.env),
    };
  }
  if (typeof rec.url === "string") {
    const remote: RemoteMcpConfig = {
      url: rec.url,
      headers: toStringRecord(rec.headers),
    };
    const type = remoteKindOf(rec.type);
    if (type) remote.type = type;
    return remote;
  }
  return null;
}

/**
 * The optimistic entry an `updateMcp` patch leaves behind: the patch laid over
 * the current entry, unless that candidate carries BOTH a `command` and a `url`
 * — a patch that switches config family. The patch is then a complete entry of
 * its own and replaces the old one whole, which is exactly the rule
 * `MCPManager.updateConfig` applies on the gateway.
 */
export function mergeMcpPatch(
  current: McpConfig | undefined,
  patch: Partial<McpConfig>,
): McpConfig {
  const candidate = { ...(current ?? {}), ...patch } as Json;
  const switchesFamily = typeof candidate.command === "string" && typeof candidate.url === "string";
  return toMcpConfig(switchesFamily ? patch : candidate) ?? (patch as McpConfig);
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

/** A count from the payload, or 0: an absent or non-numeric one reads as 0. */
function countOf(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

/**
 * The `counts` object of one `GET /mcps/running` entry. A missing object, a
 * missing key or a non-numeric value all read as 0 — never as `undefined`,
 * which would force every consumer to guard the arithmetic.
 */
export function toCounts(value: unknown): McpCounts {
  const rec = asJson(value);
  if (!rec) return { resources: 0, resourceTemplates: 0, prompts: 0 };
  return {
    resources: countOf(rec.resources),
    resourceTemplates: countOf(rec.resourceTemplates),
    prompts: countOf(rec.prompts),
  };
}

/** An optional string field: kept only when the payload really carries a string. */
function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function toResources(value: unknown): McpResource[] {
  if (!Array.isArray(value)) return [];
  const out: McpResource[] = [];
  for (const entry of value) {
    if (entry === null || typeof entry !== "object") continue;
    const rec = entry as Json;
    // Both `uri` and `name` are required by the gateway's own type: an item
    // without them is malformed and dropped rather than invented.
    if (typeof rec.uri !== "string" || typeof rec.name !== "string") continue;
    const resource: McpResource = { uri: rec.uri, name: rec.name };
    const description = optionalString(rec.description);
    if (description !== undefined) resource.description = description;
    const mimeType = optionalString(rec.mimeType);
    if (mimeType !== undefined) resource.mimeType = mimeType;
    out.push(resource);
  }
  return out;
}

function toResourceTemplates(value: unknown): McpResourceTemplate[] {
  if (!Array.isArray(value)) return [];
  const out: McpResourceTemplate[] = [];
  for (const entry of value) {
    if (entry === null || typeof entry !== "object") continue;
    const rec = entry as Json;
    if (typeof rec.uriTemplate !== "string" || typeof rec.name !== "string") continue;
    const template: McpResourceTemplate = { uriTemplate: rec.uriTemplate, name: rec.name };
    const description = optionalString(rec.description);
    if (description !== undefined) template.description = description;
    const mimeType = optionalString(rec.mimeType);
    if (mimeType !== undefined) template.mimeType = mimeType;
    out.push(template);
  }
  return out;
}

function toPromptArguments(value: unknown): McpPromptArgument[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: McpPromptArgument[] = [];
  for (const entry of value) {
    if (entry === null || typeof entry !== "object") continue;
    const rec = entry as Json;
    if (typeof rec.name !== "string") continue;
    const argument: McpPromptArgument = { name: rec.name };
    const description = optionalString(rec.description);
    if (description !== undefined) argument.description = description;
    if (typeof rec.required === "boolean") argument.required = rec.required;
    out.push(argument);
  }
  return out;
}

function toPrompts(value: unknown): McpPrompt[] {
  if (!Array.isArray(value)) return [];
  const out: McpPrompt[] = [];
  for (const entry of value) {
    if (entry === null || typeof entry !== "object") continue;
    const rec = entry as Json;
    if (typeof rec.name !== "string") continue;
    const prompt: McpPrompt = { name: rec.name };
    const description = optionalString(rec.description);
    if (description !== undefined) prompt.description = description;
    const promptArguments = toPromptArguments(rec.arguments);
    if (promptArguments !== undefined) prompt.arguments = promptArguments;
    out.push(prompt);
  }
  return out;
}

/**
 * `GET /mcps/:name/resources`: the resources, resource templates and prompts of
 * one running server. Anything missing or malformed reads as an empty list.
 */
export function toMcpResources(value: unknown): McpServerResources {
  const rec = asJson(value);
  if (!rec) return { resources: [], resourceTemplates: [], prompts: [] };
  return {
    resources: toResources(rec.resources),
    resourceTemplates: toResourceTemplates(rec.resourceTemplates),
    prompts: toPrompts(rec.prompts),
  };
}

/**
 * `GET /mcps/running`: `{ tools, kind, url?, authed, counts }` per server;
 * `kind` defaults to stdio and every count defaults to 0. `authed` is true only
 * when the payload says exactly `true` — anything else (absent, false, a
 * string) means "no OAuth token".
 */
export function toRunningMap(value: unknown): Record<string, McpRunning> {
  const out: Record<string, McpRunning> = {};
  if (value === null || typeof value !== "object") return out;
  for (const [name, entry] of Object.entries(value as Json)) {
    if (entry === null || typeof entry !== "object") continue;
    const rec = entry as Json;
    const kind = rec.kind === "http" || rec.kind === "sse" ? rec.kind : "stdio";
    const running: McpRunning = {
      tools: asStringArray(rec.tools) ?? [],
      kind,
      authed: rec.authed === true,
      counts: toCounts(rec.counts),
    };
    if (typeof rec.url === "string") running.url = rec.url;
    out[name] = running;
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

export function handleDelete(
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

/** The failure arm every mutation shares: the one shape a transport error can be. */
export function networkFailure<
  T extends MutationResult | DeleteResult | AuthorizeResult,
>(status = 0): T {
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

/**
 * The surfaces of one running server, keyed by server name: `resources`,
 * `resourceTemplates` and `prompts` as `GET /mcps/:name/resources` answered
 * them. An absent key means "not loaded yet", never "has none".
 */
const [mcpResources, setMcpResources] = createSignal<Record<string, McpServerResources>>({});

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

/**
 * `GET /mcps/running` answers `Record<string, { tools: string[], kind, url?,
 * authed, counts }>`: one entry per running server, with the counts of the
 * surfaces it advertised at connect time.
 */
export async function loadRunningMcps(): Promise<void> {
  try {
    const { data, error } = await api.mcps.running.get();
    if (error) return;
    setRunningMcps(toRunningMap(data));
  } catch {
    // leave the previous map in place
  }
}

/** Drops the stored surfaces of one server: it stopped, or it was deleted. */
function clearMcpResources(name: string): void {
  setMcpResources((prev) => {
    if (!(name in prev)) return prev;
    const next = { ...prev };
    delete next[name];
    return next;
  });
}

/**
 * `GET /mcps/:name/resources` — the resources, resource templates and prompts of
 * ONE running server, stored under its name. Inspection only: nothing here
 * makes any of them callable by an agent.
 *
 * A failure (the server is not running, or the call did not go through) leaves
 * the previous entry exactly as it was.
 */
export async function loadMcpResources(name: string): Promise<void> {
  try {
    const { data, error } = await api.mcps({ name }).resources.get();
    if (error) return;
    setMcpResources((prev) => ({ ...prev, [name]: toMcpResources(data) }));
  } catch {
    // leave the previous entry in place
  }
}

export async function startMcp(name: string): Promise<MutationResult> {
  try {
    const result = await api.mcps({ name }).start.post();
    const started = handleMutation(result, "start failed", () => {});
    if (started.ok) {
      await loadRunningMcps();
      return started;
    }
    // A 401 carries `{ error, needsAuth: true }`: the server is reachable but
    // wants an OAuth authorization first. The flag comes off the failure body —
    // `handleMutation` only surfaces the message, so read it here.
    const body = asJson(failureOf(result.error)?.value);
    return body?.needsAuth === true
      ? { ok: false, status: started.status, error: started.error, needsAuth: true }
      : started;
  } catch {
    return networkFailure<MutationResult>();
  }
}

/**
 * `POST /mcps/:name/auth` — begin (or finish) the OAuth flow of one server.
 *
 * `{ authorizeUrl }` means the browser has to be sent there: the URL is handed
 * back untouched and the caller opens it. `{ authorized: true }` means the
 * gateway completed the flow on its own (a stored refresh token, or a
 * client_credentials token), so the caller can go straight to starting it.
 */
export async function authorizeMcp(name: string): Promise<AuthorizeResult> {
  try {
    const result = await api.mcps({ name }).auth.post();
    const failure = failureOf(result.error);
    if (failure) {
      return {
        ok: false,
        status: failure.status,
        error: edenErrorText(failure.value, "authorize failed"),
      };
    }
    const body = asJson(result.data);
    const authorizeUrl = typeof body?.authorizeUrl === "string" ? body.authorizeUrl : undefined;
    return authorizeUrl === undefined ? { ok: true } : { ok: true, authorizeUrl };
  } catch {
    return networkFailure<AuthorizeResult>();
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
      // The stored surfaces belong to an instance that is gone.
      clearMcpResources(name);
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
    // The route body carries both config families, so the patch goes as-is; the
    // gateway decides what it means (see `mergeMcpPatch` for the same rule on
    // the optimistic side).
    const result = await api.mcps({ name }).put(patch);
    return handleMutation(result, "update failed", (body) => {
      setMcps((prev) => ({
        ...prev,
        [name]: toMcpConfig(body) ?? mergeMcpPatch(prev[name], patch),
      }));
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
      // The stored surfaces of a deleted server are of no use to anyone.
      clearMcpResources(name);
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
 * `POST /resources/usage`. The gateway decides what counts as a reference;
 * nothing here re-derives it from the loaded agents.
 */
const [usage, setUsage] = createSignal<Record<string, string[]>>({});

/** Stores the usage of every name in `names` for `kind`; keeps the old entries on error. */
export async function loadUsage(kind: ResourceType, names: string[]): Promise<void> {
  const targets = [...new Set(names.filter((name) => name.length > 0))];
  if (targets.length === 0) return;

  try {
    // One request for the whole page; the response schema types `data` as
    // `name -> agent ids`, so no narrowing is needed here.
    const { data, error } = await api.resources.usage.post({
      kind: usageKindOf(kind),
      names: targets,
    });
    if (error) return;
    setUsage((prev) => {
      const next = { ...prev };
      for (const name of targets) next[usageKey(kind, name)] = data[name] ?? [];
      return next;
    });
  } catch {
    // leave the previous entries in place
  }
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

export { prompts, promptContent, promptLoading, skills, mcps, runningMcps, mcpResources };
