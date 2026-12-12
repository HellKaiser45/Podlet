import { t } from 'elysia'
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type {
  ChatCompletionTool,
  ChatCompletionChunk,
  ChatCompletionMessageToolCall,
  ChatCompletionMessageParam,
  ChatCompletionAssistantMessageParam,
  ChatCompletionUserMessageParam,
  PodletContentPart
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
  agentId: t.String(),
  decision: t.Optional(t.Record(t.String(), UserDecisionSchema)),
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

//===========================================================
/** MCP config */
export interface MCPConfig {
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

export interface MCPInstance {
  client: Client;
  tools: ChatCompletionTool[]
}

//===========================================================
export type ReasoningEffort = "low" | "medium" | "high" | "none";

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
  /** When true the LiteLLM call carries `web_search_options: {}`. */
  web_search?: boolean;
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
  agentId: string
  decision?: Record<string, UserDecision>
}

//====================================================================================
// Events modified types
// ===================================================================================

export type RunFinishedEvent = AGUIRunFinishedEvent & {
  result: AgentStackFrame
}

export type CustomBaseEvent = WithAgentId<AGUIEvent>;

export interface HeartbeatEvent {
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
}

/**
 * A tool the PROVIDER executed itself (e.g. web_search): the search ran upstream
 * and the result arrives as citations, not as a tool call we can execute.
 */
export interface ProviderToolEvent {
  type: "provider_tool";
  name: string;
  citations: Array<Record<string, unknown>>;
}

/** SSE events emitted by the Python LLM service. */
export type AgentStreamEvent =
  | { type: "chunk"; chunk: LiteLLMStreamedChunk }
  | { type: "error"; error: string; error_type?: string }
  | ProviderToolEvent;

/** Attachment kinds a model may accept. Nothing is discovered; the user sets these. */
export type CapabilityFlag = 'image' | 'video' | 'audio' | 'file';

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
   * Provider-run web search. When true, the LiteLLM call is made with
   * `web_search_options: {}`; when false or absent nothing is sent.
   */
  web_search?: boolean;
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
export interface ApprovalStatus {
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
}

export function isAssistantWithToolCalls(
  msg: LiteLLMMessage
): msg is Extract<LiteLLMMessage, { role: 'assistant' }> & { tool_calls: ChatCompletionMessageToolCall[] } {
  return msg.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0;
}

/**
 * Narrows a stream item to the provider-executed-tool event, so the consuming
 * loop can `continue` and leave the remaining code typed as a streamed chunk.
 */
export function isProviderToolEvent(e: unknown): e is ProviderToolEvent {
  return !!e && typeof e === 'object' && (e as { type?: unknown }).type === 'provider_tool';
}


export interface AgentStackFrame {
  frame_id: string;
  parent_frame_id?: string;
  answering_tool_call_id?: string;
  agent_id: string;
  history: LiteLLMMessage[];
  pending_approvals: PendingApproval[];
  status: "running" | "suspended" | "completed" | "error";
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
  COMPLETED = 'COMPLETED',
  FAILED = 'FAILED',
}

export interface ExecutionContext {
  input: RunAgentInput;
  frame: AgentStackFrame;
  currentState: AgentState;
  iteration: number;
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
    iteration: 0,
    maxIterations: maxIterations ?? DEFAULT_MAX_ITERATIONS,
  }
}
