import { ChatCompletionTool, ChatCompletionToolMessageParam } from 'openai/resources/index'
import { AgentChatLoop } from './../agent-loop/chat-loop'
import { AgentStackFrame, AgentToolSuspended, createContext, RunAgentInput } from '../types'
import AppContainer from '../runtime';


export class AgentToolManager {
  private container: AppContainer
  private static MAX_DEPTH = 3;

  constructor(container: AppContainer) {
    this.container = container
  }

  async getAgentAsToolDefinition(agentIds: string[]): Promise<ChatCompletionTool[]> {
    const tools: ChatCompletionTool[] = [];
    for (const agentId of agentIds) {
      const agent = this.container.agentManager.agents[agentId]
      // A generator child only accepts `references` when it renders an image or
      // a video: a speech agent has no image input at all.
      const kind = agent ? this.container.modelManager.load(agent.model)?.kind : undefined
      const isMediaGenerator = kind === 'image' || kind === 'video'

      const properties: Record<string, any> = {
        task: { type: "string", description: "Task to delegate to the agent explained clearly in natural language and given with necessary piecies of context." },
        previous_action_summary: {
          type: "string",
          description: "Brief summary of what happened in the previous step (e.g., 'Created folder X')."
        },
        workspace_path: {
          type: "string",
          description: "The current working directory where operations should happen."
        },
        relevant_files: {
          type: "array",
          items: { type: "string" },
          description: "List of file paths created or discussed so far."
        },
      }

      if (isMediaGenerator) {
        properties.references = {
          type: "array",
          items: { type: "string" },
          description: "Virtual paths (e.g. artifacts/generated/image-abc.png) of images in the workspace that the agent should use as input (for image editing or image-to-video). Only paths that exist are used."
        }
      }

      if (kind === 'video') {
        properties.seconds = {
          type: "integer",
          description: "Clip length in whole seconds. Only for video. Omit to use the agent's default."
        }
        properties.size = {
          type: "string",
          description: "Frame or image size, e.g. 1280x720 or 1024x1024. Omit for the default."
        }
      } else if (kind === 'image') {
        properties.size = {
          type: "string",
          description: "Frame or image size, e.g. 1280x720 or 1024x1024. Omit for the default."
        }
        properties.count = {
          type: "integer",
          description: "Number of images to generate. Only for image. Omit for the default."
        }
      } else if (kind === 'speech') {
        properties.voice = {
          type: "string",
          description: "Voice identifier for speech. Omit for the default."
        }
      }

      tools.push({
        type: "function",
        function: {
          name: `agent_${agentId}`,
          description: `EXECUTE task via ${agentId}. Use this tool to command the ${agentId} to perform work. Description: ${agent.agentDescription}`,
          parameters: {
            type: "object",
            properties,
            required: ["task"]
          },
        }
      })
    }
    return tools
  }

  isAgentTool(toolname: string): boolean {
    return toolname.startsWith("agent_")
  }

  async execute(
    toolName: string,
    toolCallId: string,
    args: Record<string, unknown>,
    parentFrameid: string,
    runId: string,
    threadId: string,
    depth: number = 0,
  ): Promise<ChatCompletionToolMessageParam> {

    if (depth >= AgentToolManager.MAX_DEPTH) {
      return {
        role: "tool" as const,
        tool_call_id: toolCallId,
        content: JSON.stringify({ error: `Maximum subagent depth (${AgentToolManager.MAX_DEPTH}) reached. Cannot spawn more subagents.` }),
      };
    }

    const agentId = toolName.replace("agent_", "");

    // A generator sub-agent gets the clean task text as its prompt; a chat
    // sub-agent gets it without JSON quoting.
    const userContent = typeof args.task === 'string' ? args.task : JSON.stringify(args)

    // Images the parent names for a generator child (image editing /
    // image-to-video). Only strings survive; existence is checked downstream.
    const references = Array.isArray(args.references)
      ? args.references.filter((ref): ref is string => typeof ref === 'string')
      : [];

    // Per-call generation overrides the parent may pass to a generator child.
    // Only well-typed values survive; the child resolves them against the
    // agent's own defaults downstream.
    const generation: NonNullable<RunAgentInput['generation']> = {};
    const size = typeof args.size === 'string' && args.size.trim().length > 0 ? args.size : null;
    if (size !== null) generation.size = size;
    const seconds = typeof args.seconds === 'number' && Number.isFinite(args.seconds) ? args.seconds : null;
    if (seconds !== null) generation.seconds = seconds;
    const count = typeof args.count === 'number' && Number.isFinite(args.count) ? args.count : null;
    if (count !== null) generation.count = count;
    const voice = typeof args.voice === 'string' && args.voice.trim().length > 0 ? args.voice : null;
    if (voice !== null) generation.voice = voice;
    const hasGeneration = Object.keys(generation).length > 0;

    const childFrame: AgentStackFrame = {
      frame_id: crypto.randomUUID(),
      parent_frame_id: parentFrameid,
      answering_tool_call_id: toolCallId,
      agent_id: agentId,
      history: [{ role: "user", content: userContent }],
      pending_approvals: [],
      status: "running",
    }

    const runagent: RunAgentInput = {
      message: { role: "user", content: userContent },
      runId: runId,
      threadId: threadId,
      agentId: agentId,
      ...(references.length > 0 ? { references } : {}),
      ...(hasGeneration ? { generation } : {}),
    }

    const agentContext = createContext(runagent, childFrame)

    const loop = new AgentChatLoop(agentContext, this.container, agentId)

    try {
      const result = await loop.execute()

      if (result.status === "completed") {
        const finalMessage = result.history[result.history.length - 1];
        return {
          role: "tool",
          tool_call_id: toolCallId,
          // Pass the subagent's final text through verbatim: JSON.stringify
          // wraps it in quotes and escapes its newlines, so the parent model
          // has to un-escape the report before reading it. Non-string content
          // (null / content parts) is still serialized.
          content: typeof finalMessage.content === "string"
            ? finalMessage.content
            : JSON.stringify(finalMessage.content),
        }
      } else if (result.status === "suspended") {
        throw new AgentToolSuspended(childFrame.frame_id, childFrame.agent_id)
      } else {
        throw new Error(`Unexpected error in agent tool execution: ${result.status}`)
      }
    } catch (err) {
      if (err instanceof AgentToolSuspended) throw err;
      return {
        role: "tool" as const,
        tool_call_id: toolCallId,
        content: JSON.stringify({ error: `Subagent '${agentId}' failed: ${err instanceof Error ? err.message : String(err)}` }),
      };
    }
  }
}

