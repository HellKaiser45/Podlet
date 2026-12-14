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
      tools.push({
        type: "function",
        function: {
          name: `agent_${agentId}`,
          description: `EXECUTE task via ${agentId}. Use this tool to command the ${agentId} to perform work. Description: ${agent.agentDescription}`,
          parameters: {
            type: "object",
            properties: {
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
            },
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
    const userContent = typeof args.task === 'string' ? args.task : JSON.stringify(args);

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

