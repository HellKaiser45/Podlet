import { AgentClient } from "./agent_client";
import { createDB } from "./db/db";
import { FrameCRUDClient } from "./db/db_client";
import { AgentOrchestrator } from "./orchestrator";
import AgentsManager from "./system/agents";
import ModelsManager from "./system/models";
import SkillsManager from "./system/skills";
import MCPManager from "./tools/mcp/client";
import { AppConfig } from '@podlet/types';
import { join } from "path";
import { watch, FSWatcher } from 'fs'
import { readdir, rm } from 'node:fs/promises'
import createfilesystem from "./system/files";
import { AgentToolManager } from "./tools/agents-as-tools";
import { AgentEventStream } from "./stream_handler";
import { HilManager } from "./hil/hil-manager";
import { HistoryCRUDClient } from "./db/db_history_client";
import { RunsStore } from "./cli/runs-store";
import { EventStore } from "./cli/event-store";
import PromptsManager from "./system/prompts";
import { makeTreeRemovable } from "./system/sandbox";
import { killAllShellChildren } from "./tools/core/core_tools";

/**
 * A run's presentation status in the sidebar. `null` means the run is no
 * longer live (it finished, was cancelled, errored or was reaped) and its row
 * should show no activity indicator.
 */
export type LiveRunStatus = 'running' | 'awaiting_approval' | null

/** One run-status transition pushed to sidebar subscribers. */
export interface RunStatusEvent {
  runId: string
  status: LiveRunStatus
  label: string | null
}

/**
 * Minimal in-process fan-out for run-status transitions. Subscribers are plain
 * callbacks (the SSE route registers one per connection); there is no polling
 * and no dependency on an event-emitter library.
 */
export class RunStatusBus {
  private subscribers = new Set<(event: RunStatusEvent) => void>()

  get size(): number {
    return this.subscribers.size
  }

  subscribe(listener: (event: RunStatusEvent) => void): () => void {
    this.subscribers.add(listener)
    return () => {
      this.subscribers.delete(listener)
    }
  }

  emit(event: RunStatusEvent): void {
    // Copy first: a listener may unsubscribe while we iterate.
    for (const listener of [...this.subscribers]) {
      try {
        listener(event)
      } catch (err) {
        // A broken subscriber must not disturb the run or other subscribers.
        console.error('[RunStatusBus] listener failed:', err)
      }
    }
  }
}

export default class AppContainer {
  frameCRUD: FrameCRUDClient;
  agentClient: AgentClient;
  mcpManager: MCPManager;
  modelManager: ModelsManager
  skillManager: SkillsManager;
  orchestrator: AgentOrchestrator;
  hillManager: HilManager;
  agentManager: AgentsManager;
  promptManager: PromptsManager;
  /**
   * `coreSecret` is attached by createServer() so Python-bound calls can
   * authenticate. `https` comes from the config (`server.https`).
   */
  initConfig: AppConfig & { coreSecret?: string };
  agentToolsManager: AgentToolManager;
  historyManager: HistoryCRUDClient;
  runsStore: RunsStore;
  eventStore: EventStore;
  eventManager: Record<string, AgentEventStream> = {}
  /** Fan-out for run-status transitions; the SSE route subscribes to it. */
  readonly runStatusBus = new RunStatusBus()
  private watchers: FSWatcher[] = [];

  constructor(appconfig: AppConfig) {
    this.initConfig = appconfig
    const db = createDB(appconfig.podletDir, appconfig.dbName)
    this.frameCRUD = new FrameCRUDClient(db)
    this.historyManager = new HistoryCRUDClient(db)
    this.runsStore = new RunsStore(db)
    this.eventStore = new EventStore(db)
    this.hillManager = new HilManager(appconfig.approvals)
    this.mcpManager = new MCPManager(appconfig.podletDir)
    this.modelManager = new ModelsManager(appconfig.podletDir)
    this.skillManager = new SkillsManager(appconfig.podletDir)
    this.agentManager = new AgentsManager(appconfig.podletDir)
    this.promptManager = new PromptsManager(appconfig.podletDir)
    this.agentToolsManager = new AgentToolManager(this)
    this.agentClient = new AgentClient(this)
    this.orchestrator = new AgentOrchestrator(this)
  }

  async init() {
    await createfilesystem(this.initConfig.podletDir)

    await this.collectOrphanedRunDirs()

    await Promise.all([
      this.mcpManager.init(),
      this.skillManager.LoadSkillsDefs(),
      this.modelManager.init(),
      this.agentManager.loadAll(),
    ])
    // PromptsManager has no async init needed -- it reads files on-demand

    await this.startwatchers()
  }

  /**
   * Startup garbage collection: delete per-run directories under workspace/,
   * artifacts/ and runs/ whose runId has no matching run_history row (e.g. chats
   * that were opened but never received a first message). Only UUID-shaped
   * directory names are considered, so any non-run folder placed there
   * deliberately is never touched. The workspace/ and artifacts/ sweeps also
   * collect leftovers from the pre-run-root layout.
   */
  private async collectOrphanedRunDirs(): Promise<void> {
    const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

    for (const schemeDir of ['workspace', 'artifacts', 'runs']) {
      const dirPath = join(this.initConfig.podletDir, schemeDir);

      let entries;
      try {
        entries = await readdir(dirPath, { withFileTypes: true });
      } catch {
        continue; // scheme dir doesn't exist yet -- nothing to collect
      }

      for (const entry of entries) {
        if (!entry.isDirectory() || !UUID_PATTERN.test(entry.name)) continue;
        if (await this.historyManager.exists(entry.name)) continue;

        console.log(`[GC] Removing orphaned ${schemeDir}/ directory with no chat history: ${entry.name}`);
        try {
          // A run's workspace/ is chmodded read-only, which blocks unlinking
          // its entries; restore owner-write first or rm fails with EACCES.
          await makeTreeRemovable(join(dirPath, entry.name));
          await rm(join(dirPath, entry.name), { recursive: true, force: true });
        } catch (err) {
          console.error(`[GC] Failed to remove orphaned ${schemeDir}/${entry.name}:`, err);
        }
      }
    }
  }

  private debounce(fn: () => Promise<void>, ms: number): () => void {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        fn();
      }, ms);
    };
  }

  private async startwatchers() {
    this.watchers.push(
      watch(join(this.initConfig.podletDir, 'skills'), { recursive: true },
        this.debounce(async () => await this.skillManager.LoadSkillsDefs(), 500))
    );

    this.watchers.push(
      watch(join(this.initConfig.podletDir, 'models.json'),
        this.debounce(async () => await this.modelManager.init(), 500))
    );

    this.watchers.push(
      watch(join(this.initConfig.podletDir, 'mcp.json'),
        this.debounce(async () => await this.mcpManager.init(), 500))
    );

    this.watchers.push(
      watch(join(this.initConfig.podletDir, 'agents'), { recursive: true },
        this.debounce(async () => await this.agentManager.reload(), 500))
    );
  }

  async cleanup() {
    this.watchers.forEach(w => w.close());
    // Signal in-flight shell tool children (SIGTERM to each live group). A
    // throw here must not abort the rest of teardown.
    try {
      killAllShellChildren();
    } catch (err) {
      console.error('[cleanup] Failed to signal live shell children:', err);
    }
    await this.mcpManager.stopAll();
  }
}
