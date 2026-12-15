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

  // Heartbeat configuration
  private heartbeatIntervalMs: number

  private resolveSettled!: () => void
  readonly settled: Promise<void> = new Promise<void>((resolve) => {
    this.resolveSettled = resolve
  })

  constructor(
    // One log file per run: the route passes a per-run path, not a shared one.
    logFilePath: string = "agent-events.log",
    heartbeatIntervalMs: number = 5000 // Default to 5 seconds
  ) {
    this.logWriter = Bun.file(logFilePath).writer()
    this.heartbeatIntervalMs = heartbeatIntervalMs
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

  /** Drop the oldest half of the log, keeping absolute indices meaningful. */
  private trim() {
    const dropCount = Math.floor(this.log.length / 2)
    if (dropCount === 0) return

    if (this.logStart === 0) {
      // Index 0 is the turn's first event: a subscriber that attaches late
      // still needs it to build its view, so it is never dropped.
      const first = this.log[0]
      this.log = [first, ...this.log.slice(dropCount)]
    } else {
      this.log = this.log.slice(dropCount)
      this.logStart += dropCount
    }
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
    let cursor = from > this.count ? 0 : Math.max(from, this.logStart)
    let timer: ReturnType<typeof setTimeout> | null = null

    try {
      while (true) {
        // 1. Drain everything this subscriber has not seen yet. A backlog is
        //    replayed without heartbeats: the client is not idle, it is behind.
        while (cursor < this.count) {
          const event = this.log[cursor - this.logStart]
          cursor++
          yield event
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
