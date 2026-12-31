import { t } from 'elysia'
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type {
  ChatCompletionTool,
  ChatCompletionChunk,
  ChatCompletionMessageToolCall,
  ChatCompletionMessageParam,
  ChatCompletionAssistantMessageParam,
  ChatCompletionUserMessageParam,
  PodletContentPart,
  ApprovalMode,
  RunSource,
  McpServerConfig,
  McpTransportKind
} from "@podlet/types";

import type { RunFinishedEvent as AGUIRunFinishedEvent, AGUIEvent } from "@ag-ui/core";
type WithAgentId<T> = T & { AgentId: string };

//=========================================================
// Input validation
//=========================================================
const UserDecisionSchema = t.Object({
  approved: t.Boolean(),
  feedback: t.Optional(t.String()),
})

export const RunAgentInputSchema = t.Object({
  threadId: t.String(),
  runId: t.String(),
  parentRunId: t.Optional(t.String()),
  message: t.Unsafe<ChatCompletionUserMessageParam>(t.Any()),
  attachmentIds: t.Optional(t.Array(t.String())),
  references: t.Optional(t.Array(t.String())),
  agentId: t.String(),
  decision: t.Optional(t.Record(t.String(), UserDecisionSchema)),
  generation: t.Optional(t.Object({
    size: t.Optional(t.String()),
    seconds: t.Optional(t.Number()),
    count: t.Optional(t.Number()),
    voice: t.Optional(t.String()),
  })),
  headless: t.Optional(t.Boolean()),
  approvalMode: t.Optional(t.Unsafe<ApprovalMode>(t.String())),
  source: t.Optional(t.Unsafe<RunSource>(t.String())),
  canClientAnswer: t.Optional(t.Boolean()),
  runRecordId: t.Optional(t.String()),
})

// - - - - - - - 
export const FileUploadSchema = t.Object({
  runId: t.String(),
  files: t.Files()
})

export type FileUpload = typeof FileUploadSchema['static']


export type FileResponse = {
  name: string;
  vpath: string;
  id: string;
  type: "text" | "image"
}
// ===========================
// CUSTOM ERRORS
// ==========================
export class AgentToolSuspended extends Error {
  constructor(
    public readonly childFrameId: string,
    public readonly agentId: string,
  ) {
    super(`Child agent ${agentId} suspended (frame: ${childFrameId})`);
    this.name = "AgentToolSuspended";
  }
}

/**
 * A subagent called `ask_parent`: it cannot continue without an answer from the
 * agent that delegated to it. Raised from the tool dispatch and caught by the
 * same pass that handles `AgentToolSuspended`, which parks the frame in
 * `DelegationMemory` (in memory only — no db row).
 */
export class ParentQuestionPending extends Error {
  constructor(public readonly question: string) {
    super(`Subagent asked its parent: ${question}`);
    this.name = "ParentQuestionPending";
  }
}

//===========================================================
/** @deprecated Use `McpServerConfig` from `@podlet/types`. Kept as an alias so existing imports keep compiling. */
export type MCPConfig = McpServerConfig;
export type { McpServerConfig };

export interface MCPInstance {
  client: Client;
  tools: ChatCompletionTool[]
  /** Server-level usage manual from `initialize`, trimmed. Absent when the server sends none. */
  instructions?: string
  /** The transport kind that actually connected (after any fallback probe). */
  kind: McpTransportKind
  /** String form of the endpoint; present only for remote kinds. */
  url?: string
  /**
   * Fingerprint of the EFFECTIVE config this instance was connected with: the
   * normalized entry plus a hash of the resolved header/secret map. The manager
   * compares it against the config that is current now to decide whether the
   * connection can be kept or has to be replaced. It is a hash and nothing else
   * (no secret leaves the resolver), so holding it and logging it are both
   * safe. Absent on instances a test builds by hand.
   */
  fingerprint?: string
  /**
   * Concrete resources the server listed at connect time (`resources/list`),
   * stripped to plain fields. Always set — an empty array when the server
   * advertises no `resources` capability or its listing failed.
   */
  resources?: Array<{ uri: string; name: string; description?: string; mimeType?: string }>
  /**
   * Resource templates the server listed at connect time
   * (`resources/templates/list`). Always set — empty when unadvertised or when
   * the server implements the capability without the templates call.
   */
  resourceTemplates?: Array<{ uriTemplate: string; name: string; description?: string; mimeType?: string }>
  /**
   * Prompts the server listed at connect time (`prompts/list`), with their
   * argument descriptors. Always set — empty when the server advertises no
   * `prompts` capability or its listing failed.
   */
  prompts?: Array<{ name: string; description?: string; arguments?: Array<{ name: string; description?: string; required?: boolean }> }>
}

//===========================================================
type ReasoningEffort = "low" | "medium" | "high" | "none";

/** Payload to send to the chat endpoint */
export interface AgentRequest {
  // Core Model Info
  provider: string;
  model: string;
  system_prompt: string;
  history: Array<{ role: string; content: string | PodletContentPart[];[key: string]: any }>;

  // Environment/Config
  configpath: string;
  api_key_name?: string;

  // Model Parameters
  temperature?: number;
  reasoning_effort?: ReasoningEffort;
  base_url?: string;

  // Advanced
  tools?: any[];
  response_format?: Record<string, any>;

  /** Model-level escape hatch, shallow-merged into the LiteLLM kwargs. */
  request_body?: Record<string, unknown>;
}

//=======================================================================================
// API Input types
//=======================================================================================

/** HIL definition for the frontend to backend */
export interface UserDecision {
  /** if the HIL challenge is approved or not */
  approved: boolean;
  /** A feedback should be retrieved if the user rejected the HIL */
  feedback?: string;
}

/** Main Chat API input*/
export interface RunAgentInput {
  threadId: string
  runId: string
  parentRunId?: string
  message: ChatCompletionUserMessageParam
  attachmentIds?: string[]
  /**
   * Virtual paths (`artifacts/...`) of images in this run used as generation
   * input. Set by the API route from the user's own turn, and also set by a
   * parent agent (`agents-as-tools`) that names the images its generator child
   * should work on.
   */
  references?: string[]
  /**
   * Virtual paths of audio files (voice track) used as input for a video
   * generation. Set by a parent agent or taken from audio attachments.
   */
  audioReferences?: string[]
  agentId: string
  decision?: Record<string, UserDecision>
  /**
   * Per-call generation overrides for an agent whose model has a generator
   * `kind` (image / video / speech). Each field beats the agent's own default
   * (`Agent.generation`); an absent field leaves the agent default, then the
   * model's `request_body` / provider default, in charge.
   */
  generation?: {
    size?: string
    seconds?: number
    count?: number
    voice?: string
  }
  /**
   * True when the caller cannot answer approval cards (a non-interactive CLI
   * or API client). Absent/false keeps the UI approval flow unchanged.
   */
  headless?: boolean
  /** How a headless run resolves approvals; absent denies when no client can answer. */
  approvalMode?: ApprovalMode
  /** Surface that started the run. Defaults to 'ui' (or 'cli' when headless). */
  source?: RunSource
  /**
   * Whether an attached client can answer approval cards. Defaults to
   * `!headless`, preserving the UI behaviour where every non-headless run can
   * answer. An API run passes true with `interactive: true`.
   */
  canClientAnswer?: boolean
  /**
   * Durable run-record id (`runs.run_id`) for this execution, when the caller
   * created the row before starting the orchestrator (e.g. POST /v1/runs). Also
   * written back by the orchestrator so the chat loop can emit run events.
   */
  runRecordId?: string
}

//====================================================================================
// Events modified types
// ===================================================================================

type RunFinishedEvent = AGUIRunFinishedEvent & {
  result: AgentStackFrame
}

export type CustomBaseEvent = WithAgentId<AGUIEvent>;

interface HeartbeatEvent {
  type: "heartbeat";
  timestamp: string;
}

export type StreamEvent = CustomBaseEvent | HeartbeatEvent;

//=======================================================================================
// Config related types
//=======================================================================================
/** Skill config */

/** Skill frontmatter */
export interface SkillFrontmatter {
  name: string;
  description: string;
}

export interface Skillneeded extends SkillFrontmatter {
  location: string;
  /** Directory holding the SKILL.md, relative to the skills root, `/`-separated. Internal: callers use `name`. */
  dir: string;
}

/** Skill as listed in the skills UI (no filesystem location exposed) */
export interface SkillInfo {
  name: string;
  description: string;
}

/** Full skill content, used by the read/create/update endpoints */
export interface SkillDetail extends SkillInfo {
  /** Markdown body, i.e. everything after the YAML front matter */
  body: string;
  /** Relative POSIX paths of every file inside the skill directory */
  files: string[];
}

/** SSE events emitted by the Python LLM service. */
export type AgentStreamEvent =
  | { type: "chunk"; chunk: LiteLLMStreamedChunk }
  | { type: "error"; error: string; error_type?: string };

/**
 * What a model produces. Absent on a model entry means it is a chat model.
 */
export type ModelKind = 'image' | 'video' | 'speech';

/** Stored per model in models.json. An absent field means "not accepted". */
export interface ModelCapabilities {
  image: boolean;
  video: boolean;
  audio: boolean;
  file: boolean;
}

/** Capability flags after resolution; anything unset reads as false. */
export interface ResolvedCapabilities {
  image: boolean;
  video: boolean;
  audio: boolean;
  file: boolean;
}

/** ~/.podelet/models.json */
export interface ModelConfig {
  provider: string;
  model: string;
  api_key_name?: string;
  temperature?: number;
  base_url?: string;
  /**
   * What this model produces: an image, a video or speech. Absent means the
   * model is a chat model, and a chat model is the only kind the chat loop
   * understands.
   */
  kind?: ModelKind;
  capabilities?: ModelCapabilities;
  /**
   * Extra LiteLLM kwargs for this model, merged shallowly into every request
   * (a key here replaces the one Podlet sends). Reserved keys are rejected.
   */
  request_body?: Record<string, unknown>;
}

/** ~/.podelet/agents/*.json */
export interface Agent {
  /** Agent name transmitted by the instance */
  agentId: string;
  /** Agent description as defined by the user */
  agentDescription: string;
  /** Model name - given by the provider not a custom name */
  model: string;
  /** System prompt of the agent */
  system_prompt: string;
  /* List of Mcps names available by to the agent (and they must be in the config file for mcps)*/
  mcps?: string[];
  /** List of skills names available to the agent (and they must be in the folder for skills)*/
  skills?: string[];
  /** List agent names to pass to the agent as tools */
  subAgents?: string[];
  /** if we want a particular output format */
  response_format?: Record<string, any>;
  /**
   * Thinking/reasoning effort for this agent. Forwarded verbatim to litellm as
   * `reasoning_effort`, which owns the per-provider mapping. 'default' (or an
   * absent field) sends nothing and lets the provider decide.
   */
  thinking?: AgentThinking;
  /**
   * Generation defaults for an agent whose model has a generator `kind`
   * (image / video / speech). Every field is optional and only sent when set;
   * the object carries no meaning for a chat model.
   */
  generation?: AgentGeneration;
}

/** Size / duration / voice requested when a generator model runs. */
export interface AgentGeneration {
  size?: string;
  /** Duration in seconds as an integer. Older agents still store a string. */
  seconds?: number;
  /** How many images to render (image kind only, integer >= 1). */
  count?: number;
  voice?: string;
}

export type AgentThinking = 'default' | 'none' | 'low' | 'medium' | 'high';

//===================================================================================
// File system related types
// ==================================================================================




//===================================================================================
// Return types from the chat endpoint 
// ==================================================================================

/** LiteLLM backend I use seems to return something close to openai standard with come changes */
export interface LiteLLMStreamedChunk extends Omit<ChatCompletionChunk, "choices"> {
  choices: LiteLLMChoice[];
}

export interface LiteLLMChoice extends Omit<ChatCompletionChunk.Choice, "delta"> {
  delta: LiteLLMDelta;
}

/** This is the difference from original delta because litellm handle and support different thinking properties and it is their way to do it */
export interface LiteLLMDelta extends ChatCompletionChunk.Choice.Delta {
  reasoning_content?: string | null;
  thinking_blocks?: ThinkingAnthropic[] | null;
}


export interface ThinkingAnthropic {
  type: "thinking",
  thinking: string;
  signature: string;
}

//======================================================================
//HIL Approval related stuff
//======================================================================
interface ApprovalStatus {
  approval: "approved" | "rejected" | "pending";
  feedback?: string;
}

export interface PendingApproval {
  tool_call: ChatCompletionMessageToolCall
  requires_approval: boolean;
  approval_status: ApprovalStatus;
  description?: string;
}


//=======================================================================
//Checkpoint Agent Stack Frame
//=======================================================================

export type LiteLLMMessage = (ChatCompletionMessageParam | ChatCompletionAssistantMessageParam) & {
  reasoning_content?: string | null;
  thinking_blocks?: ThinkingAnthropic[] | null;
  /** Media produced by a generator agent in this turn. Never sent to Python. */
  artifacts?: GeneratedArtifact[];
}

/**
 * One media file a generator agent produced. `path` is virtual; the file itself
 * lives under the run's `artifacts/generated/`.
 */
export interface GeneratedArtifact {
  id: string;
  kind: ModelKind;
  /** "<provider>/<model>" */
  model: string;
  /** Virtual path, e.g. "artifacts/generated/image-1712345678901.png" */
  path: string;
  mime: string | null;
  bytes: number | null;
  status: 'pending' | 'done' | 'error';
  prompt: string;
  /** Last stage name reported by the generation service. */
  stage: string | null;
  /** epoch ms */
  startedAt: number;
  jobId: string | null;
  error: string | null;
}

export function isAssistantWithToolCalls(
  msg: LiteLLMMessage
): msg is Extract<LiteLLMMessage, { role: 'assistant' }> & { tool_calls: ChatCompletionMessageToolCall[] } {
  return msg.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0;
}

export interface AgentStackFrame {
  frame_id: string;
  parent_frame_id?: string;
  answering_tool_call_id?: string;
  agent_id: string;
  history: LiteLLMMessage[];
  pending_approvals: PendingApproval[];
  status: "running" | "suspended" | "completed" | "error";
  /**
   * Set when a subagent suspended on an `ask_parent` call: the question it is
   * waiting for an answer to. The conversation HANDLE is not set here — the
   * delegation manager assigns it when it parks the frame.
   */
  pending_question?: { question: string };
}



// ===========================
// CONTEXT
// ==========================
/**NOTE: This is the full agentState : the context of the execution 
 * It is for one and only one agent loop not the full context though
 *The full context is managed by a persistant checkpoint (loop vs orchestrator)
 * */

export enum AgentState {
  INITIALIZING = 'INITIALIZING',
  CALLING_LLM = 'CALLING_LLM',
  EXECUTING_TOOLS = 'EXECUTING_TOOLS',
  AWAITING_APPROVAL = 'AWAITING_APPROVAL',
  /** A subagent asked its parent a question; the loop parks the frame and stops. */
  AWAITING_PARENT = 'AWAITING_PARENT',
  COMPLETED = 'COMPLETED',
  FAILED = 'FAILED',
}

export interface ExecutionContext {
  input: RunAgentInput;
  frame: AgentStackFrame;
  currentState: AgentState;
  maxIterations: number;

  error?: string;
}

export const DEFAULT_MAX_ITERATIONS = 1000;

export function createContext(
  input: RunAgentInput,
  frame: AgentStackFrame,
  maxIterations?: number,
): ExecutionContext {
  return {
    input,
    frame,
    currentState: AgentState.INITIALIZING,
    maxIterations: maxIterations ?? DEFAULT_MAX_ITERATIONS,
  }
}
