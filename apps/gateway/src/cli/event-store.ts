import { and, asc, desc, eq, gt } from 'drizzle-orm';
import type { CliEvent } from '@podlet/types';
import { runEvents } from '../db/schemas';
import { createDB } from '../db/db';

/** Payload carried by an event, without the runId/seq/type envelope. */
export type CliEventPayload<T extends CliEvent['type']> = Omit<
  Extract<CliEvent, { type: T }>,
  'runId' | 'seq' | 'type'
>;

export type CliEventOf<T extends CliEvent['type']> = Extract<CliEvent, { type: T }>;

export type CliEventListener = (event: CliEvent) => void;

/**
 * Durable per-run event log with monotonic `seq` and an in-process fan-out for
 * live tailing. One writer (the gateway) appends; readers replay by cursor and
 * then subscribe for anything newer.
 */
export class EventStore {
  /** Last assigned seq per run, seeded from the DB on first append. */
  private lastSeq = new Map<string, number>();
  /** Serializes appends per run so seq assignment stays monotonic. */
  private queues = new Map<string, Promise<unknown>>();
  private listeners = new Map<string, Set<CliEventListener>>();

  constructor(private db: ReturnType<typeof createDB>) { }

  private enqueue<T>(runId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(runId) ?? Promise.resolve();
    // A failed previous append must not poison the queue: run fn either way.
    const next = prev.then(fn, fn);
    this.queues.set(runId, next.catch(() => { }));
    return next;
  }

  /** Append one event to a run's log, assigning the next monotonic seq. */
  appendEvent<T extends CliEvent['type']>(
    runId: string,
    type: T,
    payload: CliEventPayload<T>,
  ): Promise<CliEventOf<T>> {
    return this.enqueue(runId, async () => {
      let last = this.lastSeq.get(runId);
      if (last === undefined) {
        const rows = await this.db
          .select({ seq: runEvents.seq })
          .from(runEvents)
          .where(eq(runEvents.runId, runId))
          .orderBy(desc(runEvents.seq))
          .limit(1);
        last = rows[0]?.seq ?? 0;
      }

      const seq = last + 1;
      this.lastSeq.set(runId, seq);

      const event = { runId, seq, type, ...payload } as CliEventOf<T>;
      await this.db.insert(runEvents).values({
        runId,
        seq,
        type,
        payloadJson: JSON.stringify(payload),
      });

      this.notify(runId, event);
      return event;
    });
  }

  /** Replay stored events with `seq > since`, oldest first. */
  async readEventsSince(runId: string, since: number = 0): Promise<CliEvent[]> {
    const rows = await this.db
      .select()
      .from(runEvents)
      .where(and(eq(runEvents.runId, runId), gt(runEvents.seq, since)))
      .orderBy(asc(runEvents.seq));

    return rows.map((row) => {
      const payload = JSON.parse(row.payloadJson) as Record<string, unknown>;
      return { ...payload, runId: row.runId, seq: row.seq, type: row.type } as CliEvent;
    });
  }

  /** Subscribe to live appends for one run; returns the unsubscribe function. */
  subscribe(runId: string, listener: CliEventListener): () => void {
    let set = this.listeners.get(runId);
    if (!set) {
      set = new Set();
      this.listeners.set(runId, set);
    }
    set.add(listener);
    return () => {
      const current = this.listeners.get(runId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.listeners.delete(runId);
    };
  }

  private notify(runId: string, event: CliEvent): void {
    const set = this.listeners.get(runId);
    if (!set) return;
    // Copy first: a listener may unsubscribe while we iterate.
    for (const listener of [...set]) {
      try {
        listener(event);
      } catch (err) {
        // A broken subscriber must not disturb the run or other subscribers.
        console.error('[event-store] listener failed:', err);
      }
    }
  }
}

/**
 * Emit an event without ever letting a store failure take down the run.
 * Failures are logged to stderr and swallowed.
 */
export async function safeAppendEvent<T extends CliEvent['type']>(
  eventStore: EventStore | undefined,
  runId: string | null | undefined,
  type: T,
  payload: CliEventPayload<T>,
): Promise<void> {
  if (!eventStore || !runId) return;
  try {
    await eventStore.appendEvent(runId, type, payload);
  } catch (err) {
    console.error(`[event-store] Failed to append ${type} for run ${runId}:`, err);
  }
}
