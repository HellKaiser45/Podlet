import { createSignal } from "solid-js";
import { createStore, produce } from "solid-js/store";
import { revalidate } from "@solidjs/router";
import { api } from "../utils/api/share.api";

/** Status the gateway reports for a run that is still live. Terminal runs are null. */
export type LiveRunStatus = "running" | "awaiting_approval";

export interface LiveRun {
  status: LiveRunStatus;
  label: string | null;
}

interface SnapshotFrame {
  type: "snapshot";
  runs: Array<{ runId: string; status: LiveRunStatus; label: string | null }>;
}

interface RunStatusFrame {
  type: "run_status";
  runId: string;
  status: LiveRunStatus | null;
  label: string | null;
}

interface HeartbeatFrame {
  type: "heartbeat";
  timestamp: string;
}

type StatusFrame = SnapshotFrame | RunStatusFrame | HeartbeatFrame;

// Authoritative set of currently-live runs, keyed by runId. Every snapshot
// replaces it wholesale; transition frames patch single entries.
const [liveRuns, setLiveRuns] = createStore<Record<string, LiveRun>>({});

// Flips true once the first snapshot lands. Until then the sidebar may show the
// status that came with the initial /runids load; after it, this map is the
// truth so a stale runids response can never keep a badge lit.
const [snapshotReady, setSnapshotReady] = createSignal(false);

export { liveRuns, snapshotReady };

export function liveRunStatus(runId: string): LiveRunStatus | null {
  return liveRuns[runId]?.status ?? null;
}

// Run ids the sidebar currently renders a row for. A transition for an id
// outside this set means a run this tab has never listed, so the list has to be
// refetched once to surface the row.
let _knownRunIds = new Set<string>();
export function setKnownRunIds(ids: Iterable<string>) {
  _knownRunIds = new Set(ids);
}

let _revalidating = false;
function requestRunIdsRevalidate() {
  if (_revalidating) return;
  _revalidating = true;
  void Promise.resolve(revalidate("runIds")).finally(() => {
    _revalidating = false;
  });
}

function applySnapshot(runs: SnapshotFrame["runs"]) {
  setLiveRuns(produce(map => {
    for (const key of Object.keys(map)) delete map[key];
    for (const run of runs) {
      if (run?.runId && run.status) {
        map[run.runId] = { status: run.status, label: run.label ?? null };
      }
    }
  }));
  setSnapshotReady(true);
}

function applyRunStatus(frame: RunStatusFrame) {
  const runId = frame.runId;
  if (!runId) return;
  const status = frame.status ?? null;
  if (status === null) {
    // Terminal: the badge goes away.
    setLiveRuns(produce(map => { delete map[runId]; }));
  } else {
    setLiveRuns(produce(map => {
      const existing = map[runId];
      // Transition frames always carry label: null, so keep what an earlier
      // snapshot already told us about this run.
      map[runId] = { status, label: existing?.label ?? frame.label ?? null };
    }));
  }
  if (!_knownRunIds.has(runId)) requestRunIdsRevalidate();
}

function handleFrame(frame: StatusFrame | undefined | null) {
  if (!frame || typeof frame !== "object") return;
  switch (frame.type) {
    case "snapshot":
      applySnapshot(Array.isArray(frame.runs) ? frame.runs : []);
      return;
    case "run_status":
      applyRunStatus(frame);
      return;
    case "heartbeat":
    default:
      return;
  }
}

// Bounded backoff between reconnect attempts. The last delay repeats forever so
// a gateway restart can never leave the sidebar permanently deaf.
const RECONNECT_DELAYS_MS = [1000, 2000, 5000];

function reconnectDelay(attempt: number) {
  return RECONNECT_DELAYS_MS[Math.min(attempt, RECONNECT_DELAYS_MS.length - 1)];
}

interface StatusChunk {
  data?: StatusFrame;
}

// Eden types an SSE route's payload as the raw handler output, not as the
// iterable of frames it really is; this closes the same gap chat.store closes.
function asStatusStream(value: unknown): AsyncIterable<StatusChunk> {
  return value as AsyncIterable<StatusChunk>;
}

let _started = false;
let _connectionVersion = 0;
let _abortController: AbortController | null = null;
let _reconnectTimer: ReturnType<typeof setTimeout> | undefined;

async function connect(version: number, attempt: number) {
  if (version !== _connectionVersion) return;
  const abortController = new AbortController();
  _abortController = abortController;
  let alive = false;
  try {
    const { data, error } = await api.runs.status.get({
      fetch: { signal: abortController.signal },
    });
    if (version !== _connectionVersion) return;
    if (error) {
      scheduleReconnect(version, attempt);
      return;
    }
    for await (const chunk of asStatusStream(data)) {
      if (version !== _connectionVersion) return;
      if (!alive) alive = true;
      handleFrame(chunk?.data);
    }
    if (version !== _connectionVersion || abortController.signal.aborted) return;
    // A live stream that ends cleanly still has to be re-opened; an already
    // healthy connection restarts the backoff so a drop reconnects promptly.
    scheduleReconnect(version, alive ? 0 : attempt);
  } catch (err) {
    if (version !== _connectionVersion || abortController.signal.aborted) return;
    console.error("[runs.store] Run-status stream failed:", err);
    scheduleReconnect(version, alive ? 0 : attempt);
  }
}

function scheduleReconnect(version: number, attempt: number) {
  if (version !== _connectionVersion) return;
  const delay = reconnectDelay(attempt);
  _reconnectTimer = setTimeout(() => {
    _reconnectTimer = undefined;
    void connect(version, attempt + 1);
  }, delay);
}

export function startRunStatusSubscription() {
  if (_started) return;
  _started = true;
  const version = ++_connectionVersion;
  void connect(version, 0);
}

export function stopRunStatusSubscription() {
  if (!_started) return;
  _started = false;
  // Bump the version so any in-flight connect, stream loop or reconnect timer
  // becomes a no-op.
  _connectionVersion++;
  if (_abortController) {
    _abortController.abort();
    _abortController = null;
  }
  if (_reconnectTimer !== undefined) {
    clearTimeout(_reconnectTimer);
    _reconnectTimer = undefined;
  }
}
