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
import { DelegationMemory } from "./agent-loop/delegation-memory";

/** Anything `cleanup()` can shut down: an FSWatcher or a re-arming dir watch. */
export type CloseableWatcher = { close: () => void }

/**
 * Watches the DIRECTORY `dir` for changes to any of `files`, filtered by
 * basename, and calls `onChange` for each relevant event.
 *
 * A single-file `fs.watch` follows the INODE. An atomic save — write a temp
 * file, then rename it over the target, which is what vim and most GUI editors
 * do — replaces that inode, and the watcher never fires again for the life of
 * the process: the config stays frozen until the next restart. Watching the
 * directory instead sees the entries being created, renamed and deleted, so
 * every one of those spellings of "the file changed" gets through.
 *
 * Unrelated churn in the same directory (the sqlite db and its -wal/-shm, logs,
 * other json, the run directories) is filtered out by name.
 *
 * A temp sibling of a watched name (`mcp.json.tmp`, `mcp.json.1a2b.tmp`) counts
 * too: on Linux a write-then-rename done inside one tick can surface ONLY the
 * temp name, with the rename event coalesced away — dropping it would be the
 * very frozen-config bug this replaces.
 *
 * The directory may not exist yet (first run, a wiped podlet dir): the watch is
 * re-armed every `rearmMs` instead of giving up for the rest of the process,
 * and a watcher that dies (the directory was removed, the handle recycled) is
 * re-armed the same way.
 */
export function watchFilesInDir(
  dir: string,
  files: readonly string[],
  onChange: () => void,
  options: { rearmMs?: number } = {},
): CloseableWatcher {
  const targets = new Set(files);
  const rearmMs = options.rearmMs ?? 500;
  let closed = false;
  let watcher: FSWatcher | undefined;
  let rearmTimer: ReturnType<typeof setTimeout> | undefined;

  /** True for a watched basename, and for a temp sibling of one. */
  const isRelevant = (name: string): boolean => {
    if (targets.has(name)) return true;
    for (const target of targets) {
      if (name.startsWith(`${target}.`)) return true;
    }
    return false;
  };

  const arm = (delayMs: number): void => {
    if (closed) return;
    if (delayMs > 0) {
      rearmTimer = setTimeout(() => {
        rearmTimer = undefined;
        arm(0);
      }, delayMs);
      return;
    }

    let armed: FSWatcher;
    try {
      armed = watch(dir, (_event, filename) => {
        // A platform that cannot name the entry fires blind: a reload on a
        // spurious event is cheap, a missed config change is not.
        if (filename == null) {
          onChange();
          return;
        }
        if (isRelevant(filename.toString())) onChange();
      });
    } catch {
      // Most likely ENOENT: the directory is not there (yet). Re-arm rather
      // than leaving the config unread for the rest of the process.
      arm(rearmMs);
      return;
    }

    watcher = armed;
    armed.on('error', () => {
      // A dead watcher would silently freeze the config: drop it and re-arm.
      try {
        armed.close();
      } catch {
        // Already closed.
      }
      if (watcher === armed) watcher = undefined;
      arm(rearmMs);
    });
  };

  arm(0);

  return {
    close: () => {
      closed = true;
      if (rearmTimer !== undefined) {
        clearTimeout(rearmTimer);
        rearmTimer = undefined;
      }
      try {
        watcher?.close();
      } catch {
        // Already closed.
      }
      watcher = undefined;
    },
  };
}

/**
 * Coalesces a burst of events into one reload. The reload is fire-and-forget as
 * far as the watcher is concerned, so a rejection is caught and logged here: an
 * unhandled rejection from a read that landed mid-write (or from a config that
 * cannot be parsed) would take the process down, while the next event simply
 * re-reads.
 */
export function guardedDebounce(fn: () => Promise<void>, ms: number): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      try {
        void Promise.resolve(fn()).catch((err) => {
          console.error('[watch] reload failed:', err);
        });
      } catch (err) {
        // A synchronous throw from `fn` is the same failure, one step earlier.
        console.error('[watch] reload failed:', err);
      }
    }, ms);
  };
}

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
  /**
   * Turn-scoped conversations of subagents that asked their parent a question.
   * ONE registry per container: the delegation manager parks and resumes child
   * frames through it and the orchestrator releases a run's slots when the
   * top-level turn ends. In memory only — nothing here is persisted.
   */
  delegationMemory: DelegationMemory;
  /** Fan-out for run-status transitions; the SSE route subscribes to it. */
  readonly runStatusBus = new RunStatusBus()
  private watchers: CloseableWatcher[] = [];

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
    this.delegationMemory = new DelegationMemory()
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

  private async startwatchers() {
    this.watchers.push(
      watch(join(this.initConfig.podletDir, 'skills'), { recursive: true },
        guardedDebounce(async () => await this.skillManager.LoadSkillsDefs(), 500))
    );

    // models.json and mcp.json are watched through the DIRECTORY and filtered by
    // name. A single-file watch follows the inode: an atomic save (temp file +
    // rename, which is what vim and most GUI editors do) replaces it and the
    // watcher never fires again, freezing the config until the next restart.
    this.watchers.push(
      watchFilesInDir(this.initConfig.podletDir, ['models.json'],
        guardedDebounce(async () => await this.modelManager.init(), 500))
    );

    this.watchers.push(
      watchFilesInDir(this.initConfig.podletDir, ['mcp.json'],
        guardedDebounce(async () => await this.mcpManager.init(), 500))
    );

    this.watchers.push(
      watch(join(this.initConfig.podletDir, 'agents'), { recursive: true },
        guardedDebounce(async () => await this.agentManager.reload(), 500))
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
