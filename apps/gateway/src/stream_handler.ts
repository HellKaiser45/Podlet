import type { StreamEvent } from "./types"

export type RunStatus = 'running' | 'suspended' | 'finished' | 'cancelled' | 'error'

/** Hard cap on the in-memory log: a long run must not grow without bound. */
const MAX_LOG = 4000

/**
 * One agent run's event session.
 *
 * The session outlives any single SSE connection: every subscriber reads from
 * its own absolute cursor, so a browser that reconnects (or a second tab) can
 * replay what it missed and then follow the run live. The run also carries its
 * own cancel signal and terminal status, so the connection is no longer the
 * thing that owns the run.
 */
export class AgentEventStream {
  // Absolute index of log[0]; grows when the oldest half is dropped.
  private logStart = 0
  private log: StreamEvent[] = []

  /**
   * The turn's first event (absolute index 0), pinned outside the sliding
   * window so a late subscriber can still build its view after the window has
   * moved past it. Null until the window first slides. Cleared by reset().
   */
  private firstEvent: StreamEvent | null = null

  /**
   * Bumped by reset(). An absolute cursor is only meaningful within the epoch
   * that produced it, so a subscriber that is already attached can notice the
   * turn it was reading has been replaced.
   */
  private epoch = 0

  private readonly abortController = new AbortController()
  /** The run's cancel signal, aborted by cancel(). */
  readonly signal: AbortSignal = this.abortController.signal

  private statusValue: RunStatus = 'running'
  private lastPushAt = Date.now()

  // Single wake mechanism shared by every subscriber: push()/finish() call all
  // of these, each one resolves that subscriber's current wait.
  private wakeups = new Set<() => void>()

  private logWriter: ReturnType<ReturnType<typeof Bun.file>["writer"]>
  private logtoconsole = false

  /** Root agent this run belongs to; recorded at creation and on resume. */
  agentId?: string

  // Heartbeat configuration
  private heartbeatIntervalMs: number

  private resolveSettled!: () => void
  readonly settled: Promise<void> = new Promise<void>((resolve) => {
    this.resolveSettled = resolve
  })

  constructor(
    // One log file per run: the route passes a per-run path, not a shared one.
    logFilePath: string = "agent-events.log",
    heartbeatIntervalMs: number = 5000, // Default to 5 seconds
    agentId?: string
  ) {
    this.logWriter = Bun.file(logFilePath).writer()
    this.heartbeatIntervalMs = heartbeatIntervalMs
    this.agentId = agentId
  }

  private get isTerminal(): boolean {
    return this.statusValue !== 'running' && this.statusValue !== 'suspended'
  }

  get status(): RunStatus {
    return this.statusValue
  }

  /** Absolute number of events ever pushed, i.e. the "from now on" cursor. */
  get count(): number {
    return this.logStart + this.log.length
  }

  get idleMs(): number {
    return Date.now() - this.lastPushAt
  }

  private wakeAll() {
    // Copy first: a resolver may unsubscribe itself while we iterate.
    for (const wake of [...this.wakeups]) wake()
  }

  setStatus(status: 'running' | 'suspended') {
    // Status is monotonic once the run is over; a late transition would lie
    // about a session whose subscribers have already drained and ended.
    if (this.isTerminal) return
    this.statusValue = status
    this.wakeAll()
  }

  /**
   * Start a new turn on a resumed run: the previous turn's events are already
   * replayed to whoever needed them, and a new subscriber must not have to
   * filter them out. A terminal session is immutable, so this is a no-op there.
   */
  reset() {
    if (this.isTerminal) return

    this.log = []
    this.logStart = 0
    this.firstEvent = null
    this.epoch++
    this.lastPushAt = Date.now()
    this.wakeAll()
  }

  push(event: StreamEvent) {
    if (this.isTerminal) return

    const timestamp = new Date().toISOString()
    const logString = `[${timestamp}] ${JSON.stringify(event)}\n`

    try {
      this.logWriter.write(logString)
      this.logWriter.flush()
    } catch (err) {
      // A broken log file must not take the run down with it.
      console.error(`[AgentEventStream] Failed to write to log file: ${err}`)
    }

    if (this.logtoconsole) {
      console.log(logString)
    }

    this.log.push(event)
    if (this.log.length > MAX_LOG) this.trim()
    this.lastPushAt = Date.now()

    this.wakeAll()
  }

  /**
   * Drop the oldest half of the log, keeping absolute indices meaningful.
   *
   * Invariant after a trim: `log[i]` is the event pushed at absolute index
   * `logStart + i`, so `count = logStart + log.length` never shrinks. The
   * turn's first event (absolute index 0) is pinned in `firstEvent` before the
   * window slides past it, so it stays reachable without occupying a slot in
   * the sliding window (which would shift every later index).
   */
  private trim() {
    const dropCount = Math.floor(this.log.length / 2)
    if (dropCount === 0) return

    if (this.logStart === 0) this.firstEvent = this.log[0] ?? null

    this.log = this.log.slice(dropCount)
    this.logStart += dropCount
  }

  /**
   * One subscriber. Replays everything from `from`, then follows live. The
   * generator ends once the session is terminal and this subscriber has
   * drained the log up to its end.
   */
  async *iterate(from: number = 0): AsyncGenerator<StreamEvent> {
    // A cursor past the end can only mean the log was reset under this
    // subscriber (a suspended run was resumed on the same session), so its
    // absolute cursor is meaningless now: replay the new turn from the start.
    // A cursor below the retained window is only clamped: those events are gone.
    let epoch = this.epoch
    let cursor = from > this.count ? 0 : Math.max(0, from)
    let timer: ReturnType<typeof setTimeout> | null = null

    try {
      while (true) {
        // 0. reset() bumped the epoch: this subscriber's cursor indexes a log
        //    that no longer exists, so start the new turn from its beginning.
        if (this.epoch !== epoch) {
          epoch = this.epoch
          cursor = 0
        }

        // 1. Drain everything this subscriber has not seen yet. A backlog is
        //    replayed without heartbeats: the client is not idle, it is behind.
        if (cursor < this.count) {
          if (cursor < this.logStart) {
            // Before the retained window: index 0 is pinned (a late subscriber
            // needs the turn's first event to build its view); any other
            // dropped index is skipped forward to the window.
            if (cursor === 0 && this.firstEvent !== null) {
              cursor++
              yield this.firstEvent
            } else {
              cursor = this.logStart
            }
            continue
          }
          const event = this.log[cursor - this.logStart]
          cursor++
          // Never emit a hole: an index outside the window is skipped.
          if (event !== undefined) yield event
          continue
        }

        // 2. Terminal and drained: nothing more will ever arrive.
        if (this.isTerminal) return

        // 3. Wait for either a push()/finish() or the heartbeat timeout.
        const timedOut = await new Promise<boolean>((resolve) => {
          const wake = () => {
            this.wakeups.delete(wake)
            if (timer) {
              clearTimeout(timer)
              timer = null
            }
            resolve(false)
          }
          this.wakeups.add(wake)
          // Resolving on the timeout is what triggers a heartbeat below.
          timer = setTimeout(() => {
            this.wakeups.delete(wake)
            timer = null
            resolve(true)
          }, this.heartbeatIntervalMs)
        })

        if (timedOut && !this.isTerminal) {
          // Heartbeats are not logged and not counted: they are transport only.
          yield {
            type: "heartbeat",
            timestamp: new Date().toISOString()
          }
        }
      }
    } finally {
      // No timer survives a subscriber that goes away mid-wait.
      if (timer) clearTimeout(timer)
    }
  }

  [Symbol.asyncIterator](): AsyncGenerator<StreamEvent> {
    return this.iterate(0)
  }

  cancel() {
    if (this.isTerminal) return

    this.abortController.abort()

    // While running, the code that owns the run stops on the signal and calls
    // finish() itself. Suspended has nothing running to do that, so the session
    // ends here or subscribers would wait forever.
    if (this.statusValue === 'suspended') {
      void this.finish('cancelled')
    }
  }

  async finish(status: 'finished' | 'cancelled' | 'error') {
    if (this.isTerminal) return
    this.statusValue = status

    // Wake every subscriber so they drain what is left and end their generator.
    this.wakeAll()
    this.resolveSettled()

    try {
      await this.logWriter.end()
    } catch (err) {
      console.error('[AgentEventStream] Failed to close log writer:', err)
    }
  }
}
