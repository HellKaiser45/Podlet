import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import type {
  ChatCompletionTool,
} from 'openai/resources/chat/completions';
import { LiteLLMMessage, MCPConfig, MCPInstance } from "../../types";
import { join } from "path";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { SerialQueue } from "../../utils/serial-queue";

/** The hint subset of a tool's annotations we surface to the model. */
type ToolHints = {
  readOnlyHint?: boolean
  destructiveHint?: boolean
  idempotentHint?: boolean
  openWorldHint?: boolean
}

const HINT_LABELS: Array<[keyof ToolHints, string]> = [
  ['readOnlyHint', 'read-only'],
  ['destructiveHint', 'destructive'],
  ['idempotentHint', 'idempotent'],
  ['openWorldHint', 'open-world'],
]

/**
 * A virtual-root path token (`artifacts/...` or `workspace/...`) embedded in a
 * larger string, e.g. inside a command line ("screenshot --path artifacts/x.jpg").
 * The token must start at the string start or right after whitespace, a quote,
 * `=`, `:`, `(`, `,` or `[`; those boundary characters are captured and kept
 * verbatim. `/` is deliberately NOT a boundary, otherwise an already-absolute
 * host path ("<runRoot>/artifacts/x.jpg") would be rewritten a second time, and
 * neither is a path continuation (letters, digits, `_`, `-`, `.`), so
 * "notartifacts/x" is left alone. An optional leading `./` is dropped.
 */
const VIRTUAL_PATH_TOKEN = /(^|[\s"'=:(,\[])(?:\.\/)?((?:artifacts|workspace)\/[^\s"'`()\[\],]*)/g

/**
 * MCP servers are child processes started with the gateway's cwd, not the run
 * root, so a relative virtual path ("artifacts/x.png") would point outside the
 * run. Rewrite every virtual-root token to an absolute host path before the
 * call, keeping the surrounding text and boundary character untouched. This is
 * idempotent: the rewritten host path is no longer preceded by a boundary, so a
 * second pass leaves it unchanged.
 */
export function toHostPaths(value: unknown, runRoot: string): unknown {
  if (typeof value === "string") {
    return value.replace(
      VIRTUAL_PATH_TOKEN,
      (_match, boundary: string, virtualPath: string) => boundary + join(runRoot, virtualPath),
    )
  }
  if (Array.isArray(value)) {
    return value.map(item => toHostPaths(item, runRoot));
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = toHostPaths(item, runRoot);
    }
    return out;
  }
  return value;
}

/**
 * User-local tool dirs the installer puts uv / bun / node into. The gateway may
 * be running under systemd with a minimal PATH, so those dirs are appended when
 * looking a command up — otherwise a tool that is installed looks missing.
 */
export function userLocalToolDirs(home: string = homedir()): string[] {
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA ?? join(home, 'AppData', 'Local');
    return [join(localAppData, 'node'), join(home, '.bun', 'bin'), join(home, '.local', 'bin')];
  }
  return [join(home, '.local', 'bin'), join(home, '.bun', 'bin'), join(home, '.local', 'node', 'bin')];
}

/** process.env.PATH with the user-local tool dirs appended when absent. */
export function mcpSearchPath(currentPath: string = process.env.PATH ?? '', home: string = homedir()): string {
  const sep = process.platform === 'win32' ? ';' : ':';
  const existing = currentPath.split(sep).filter(p => p.length > 0);
  const extra = userLocalToolDirs(home).filter(dir => !existing.includes(dir));
  return [...existing, ...extra].join(sep);
}

/** What to tell the user when a tool is missing, in plain language. */
type MissingToolHint = { install: string; url: string }

const MISSING_TOOL_HINTS: Record<string, MissingToolHint> = {
  uvx: { install: 'uv', url: 'https://astral.sh/uv' },
  uv: { install: 'uv', url: 'https://astral.sh/uv' },
  bunx: { install: 'Bun', url: 'https://bun.sh' },
  bun: { install: 'Bun', url: 'https://bun.sh' },
  npx: { install: 'Node.js', url: 'https://nodejs.org' },
  node: { install: 'Node.js', url: 'https://nodejs.org' },
}

/**
 * Finds the executable for an MCP server's `command`. An absolute path is
 * checked on disk; anything else is looked up on PATH (augmented with the
 * user-local tool dirs). Returns the resolved path, or throws a user-facing
 * error naming the missing command and the installer to run.
 */
export function resolveMcpCommand(mcpId: string, command: string): string {
  const isAbsolutePath = command.startsWith('/') || /^[A-Za-z]:[\\/]/.test(command) || command.startsWith('\\\\');
  if (isAbsolutePath) {
    if (existsSync(command)) return command;
  } else {
    const found = Bun.which(command, { PATH: mcpSearchPath() });
    if (found) return found;
  }

  const base = command.split(/[\\/]/).pop() ?? command;
  const hint = MISSING_TOOL_HINTS[base.toLowerCase()];
  const fix = hint
    ? `Install ${hint.install} from ${hint.url} and restart Podlet.`
    : 'Install it and restart Podlet.';
  throw new Error(`MCP server "${mcpId}" needs the "${base}" command, which is not installed. ${fix}`);
}

/**
 * MCP results come back with host paths, because the server resolved them from
 * the absolute paths we sent. The model must never see host paths, so map them
 * back to the virtual roots. Longer prefixes first, the bare run root last, so
 * no absolute run path can survive in the output.
 */
export function toVirtualPaths(text: string, runRoot: string): string {
  return text
    .split(join(runRoot, "artifacts")).join("artifacts")
    .split(join(runRoot, "workspace")).join("workspace")
    .split(runRoot).join(".")
}

/** Appends only the hints the server explicitly set to `true`; nothing is invented. */
function withHintSuffix(description: string | undefined, annotations: ToolHints | undefined): string | undefined {
  if (!annotations) return description
  const hints = HINT_LABELS
    .filter(([key]) => annotations[key] === true)
    .map(([, label]) => label)
  if (hints.length === 0) return description
  const suffix = `[${hints.join(', ')}]`
  return description ? `${description} ${suffix}` : suffix
}


export default class MCPManager {
  private filepath: string;
  mcps: Record<string, MCPConfig> = {};
  runningInstances: Record<string, MCPInstance> = {};
  private serialQueue = new SerialQueue();
  private starting: Set<string> = new Set();

  constructor(path: string) {
    this.filepath = join(path, 'mcp.json');
  }

  async init() {
    const file = Bun.file(this.filepath);
    if (!(await file.exists())) {
      this.mcps = {};
      return;
    }
    const allmymcps = await file.json();
    this.mcps = allmymcps.mcpServers
  }

  async startserver(mcpId: string) {
    const mcp = this.mcps[mcpId]
    if (this.runningInstances[mcpId]) return

    while (this.starting.has(mcpId)) {
      await new Promise(r => setTimeout(r, 100));
    }
    if (this.runningInstances[mcpId]) return;

    this.starting.add(mcpId);
    try {
      const command = resolveMcpCommand(mcpId, mcp.command);
      const transport = new StdioClientTransport({
        command,
        args: mcp.args,
        env: mcp.env,
      });

      const client = new Client(
        { name: "mcp-gateway", version: "1.0.0" },
        { capabilities: {} }
      );

      await client.connect(transport);

      const instructions = client.getInstructions()?.trim() || undefined

      const toolsResult = await client.listTools()

      const tools: ChatCompletionTool[] = toolsResult.tools.map((tool) => ({
        type: "function",
        function: {
          name: `${mcpId}_${tool.name}`,
          description: withHintSuffix(tool.description, tool.annotations),
          parameters: tool.inputSchema,
        },
      }));

      this.runningInstances[mcpId] = { client, tools, instructions }
    } finally {
      this.starting.delete(mcpId);
    }
  }

  async create(mcpsIds: string[]) {
    const servertostart = []
    for (const mcpId of mcpsIds) {
      servertostart.push(this.startserver(mcpId))
    }
    await Promise.all(servertostart)
  }

  async call(
    toolname: string,
    toolCallId: string,
    args: Record<string, unknown>,
    signal: AbortSignal | undefined,
    runRoot: string,
  ): Promise<LiteLLMMessage> {
    let mcpId: string | null = null;
    let actualToolName: string | null = null;
    for (const [id, instance] of Object.entries(this.runningInstances)) {
      const found = instance.tools.find(
        (t): t is Extract<ChatCompletionTool, { type: 'function' }> =>
          t.type === 'function' && t.function.name === toolname,
      );
      if (found) {
        mcpId = id;
        actualToolName = found.function.name.slice(id.length + 1);
        break;
      }
    }
    if (!mcpId || actualToolName === null) {
      throw new Error(`No running MCP instance found for tool: ${toolname}`);
    }
    // The signal rides on the SDK's per-request options, so a user Stop cancels
    // the in-flight MCP request rather than abandoning it mid-call.
    const result = await this.runningInstances[mcpId].client.callTool(
      { name: actualToolName, arguments: toHostPaths(args, runRoot) as Record<string, unknown> },
      undefined,
      { signal },
    )
    return {
      role: "tool",
      tool_call_id: toolCallId,
      content: toVirtualPaths(JSON.stringify(result.content), runRoot)
    }
  }

  async stop(mcpid: string) {
    if (!this.runningInstances[mcpid]) return;

    await this.runningInstances[mcpid].client.close();
    delete this.runningInstances[mcpid];
  }

  async stopAll() {
    await Promise.all(
      Object.values(this.runningInstances).map(i => i.client.close())
    );
    this.runningInstances = {};
  }

  getTools(mcpids: string[]): ChatCompletionTool[] {
    const tools: ChatCompletionTool[] = []
    for (const mcpid of mcpids) {
      tools.push(...this.runningInstances[mcpid].tools)
    }
    return tools
  }

  getInstructions(mcpIds: string[]): Array<{ id: string; instructions: string }> {
    const seen = new Set<string>()
    const result: Array<{ id: string; instructions: string }> = []
    for (const mcpId of mcpIds) {
      if (seen.has(mcpId)) continue
      seen.add(mcpId)
      const instructions = this.runningInstances[mcpId]?.instructions?.trim()
      if (!instructions) continue
      result.push({ id: mcpId, instructions })
    }
    return result
  }

  isRunning(toolName: string): boolean {
    for (const instance of Object.values(this.runningInstances)) {
      if (instance.tools.some(t => t.type === 'function' && t.function.name === toolName)) {
        return true;
      }
    }
    return false;
  }

  async createConfig(name: string, config: MCPConfig): Promise<MCPConfig> {
    return this.serialQueue.enqueue(async () => {
      if (this.mcps[name]) {
        throw new Error('MCP already exists: ' + name);
      }
      this.mcps[name] = config;
      await this.save();
      return config;
    });
  }

  async updateConfig(name: string, partial: Partial<MCPConfig>): Promise<MCPConfig> {
    return this.serialQueue.enqueue(async () => {
      if (!this.mcps[name]) {
        throw new Error('MCP not found: ' + name);
      }
      this.mcps[name] = { ...this.mcps[name], ...partial };
      await this.save();
      return this.mcps[name];
    });
  }

  async deleteConfig(name: string): Promise<void> {
    return this.serialQueue.enqueue(async () => {
      if (!this.mcps[name]) {
        throw new Error('MCP not found: ' + name);
      }
      await this.stop(name);
      delete this.mcps[name];
      await this.save();
    });
  }

  private async save(): Promise<void> {
    await Bun.file(this.filepath).write(JSON.stringify({ mcpServers: this.mcps }, null, 2));
  }
}
