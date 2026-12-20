import { eq, desc, and } from 'drizzle-orm';
import { runs } from '../db/schemas';
import { createDB } from '../db/db';
import type { CliResultRecord, RunSource, RunState, WaitingFor } from '@podlet/types';

/** A run row as exposed by the store. */
export interface RunRecord {
  runId: string;
  sessionId: string;
  agentId: string;
  state: RunState;
  waitingFor: WaitingFor | null;
  startedAt: Date;
  endedAt: Date | null;
  numTurns: number;
  result: CliResultRecord | null;
  idempotencyKey: string | null;
  requestHash: string | null;
  source: RunSource;
}

export interface CreateRunInput {
  runId: string;
  sessionId: string;
  agentId: string;
  source: RunSource;
  idempotencyKey?: string | null;
  requestHash?: string | null;
  startedAt?: Date;
}

export interface TransitionRunOptions {
  waitingFor?: WaitingFor;
  result?: CliResultRecord;
  numTurns?: number;
}

/** Legal transitions. Terminal states (done/failed/stopped) are immutable. */
const LEGAL_TRANSITIONS: Record<RunState, readonly RunState[]> = {
  working: ['blocked', 'done', 'failed', 'stopped'],
  blocked: ['working', 'done', 'failed', 'stopped'],
  done: [],
  failed: [],
  stopped: [],
};

export function isTerminalRunState(state: RunState): boolean {
  return state === 'done' || state === 'failed' || state === 'stopped';
}

export function isLegalTransition(from: RunState, to: RunState): boolean {
  return LEGAL_TRANSITIONS[from].includes(to);
}

export class RunsStore {
  constructor(private db: ReturnType<typeof createDB>) { }

  async createRun(input: CreateRunInput): Promise<void> {
    await this.db.insert(runs).values({
      runId: input.runId,
      sessionId: input.sessionId,
      agentId: input.agentId,
      state: 'working',
      waitingFor: null,
      startedAt: input.startedAt ?? new Date(),
      endedAt: null,
      numTurns: 0,
      resultJson: null,
      idempotencyKey: input.idempotencyKey ?? null,
      requestHash: input.requestHash ?? null,
      source: input.source,
    });
  }

  async getRun(runId: string): Promise<RunRecord | null> {
    const result = await this.db.select().from(runs).where(eq(runs.runId, runId)).limit(1);
    return result[0] ? this.toRunRecord(result[0]) : null;
  }

  async getRunByIdempotencyKey(key: string): Promise<RunRecord | null> {
    const result = await this.db
      .select()
      .from(runs)
      .where(eq(runs.idempotencyKey, key))
      .limit(1);
    return result[0] ? this.toRunRecord(result[0]) : null;
  }

  /** Filtered variant of listRuns: newest first, with a bounded limit. */
  async listRunsFiltered(filter: { sessionId?: string; state?: RunState; limit?: number } = {}): Promise<RunRecord[]> {
    const conditions = [];
    if (filter.sessionId) conditions.push(eq(runs.sessionId, filter.sessionId));
    if (filter.state) conditions.push(eq(runs.state, filter.state));

    const query = this.db.select().from(runs);
    const rows = await (conditions.length > 0 ? query.where(and(...conditions)) : query)
      .orderBy(desc(runs.startedAt))
      .limit(filter.limit ?? 100);
    return rows.map((row) => this.toRunRecord(row));
  }

  async listRuns(limit: number = 100): Promise<RunRecord[]> {
    const rows = await this.db
      .select()
      .from(runs)
      .orderBy(desc(runs.startedAt))
      .limit(limit);
    return rows.map((row) => this.toRunRecord(row));
  }

  async latestRunForSession(sessionId: string): Promise<RunRecord | null> {
    const rows = await this.db
      .select()
      .from(runs)
      .where(eq(runs.sessionId, sessionId))
      .orderBy(desc(runs.startedAt))
      .limit(1);
    return rows[0] ? this.toRunRecord(rows[0]) : null;
  }

  /**
   * Move a run to `to`, enforcing the state machine. Entering `blocked`
   * records what is being waited on; entering a terminal state stamps endedAt
   * and (when supplied) the result record.
   */
  async transitionRun(runId: string, to: RunState, options: TransitionRunOptions = {}): Promise<RunRecord> {
    const current = await this.getRun(runId);
    if (!current) {
      throw new Error(`Run not found: ${runId}`);
    }
    if (!isLegalTransition(current.state, to)) {
      throw new Error(`Illegal run transition: ${current.state} -> ${to} (run ${runId})`);
    }

    const terminal = isTerminalRunState(to);
    const patch: Partial<typeof runs.$inferInsert> = {
      state: to,
      waitingFor: to === 'blocked' ? (options.waitingFor ?? 'permission') : null,
    };

    if (terminal) {
      patch.endedAt = new Date();
      patch.numTurns = options.numTurns ?? options.result?.numTurns ?? current.numTurns;
      if (options.result) patch.resultJson = options.result;
    }

    await this.db.update(runs).set(patch).where(eq(runs.runId, runId));
    return (await this.getRun(runId))!;
  }

  private toRunRecord(row: typeof runs.$inferSelect): RunRecord {
    return {
      runId: row.runId,
      sessionId: row.sessionId,
      agentId: row.agentId,
      state: row.state,
      waitingFor: row.waitingFor ?? null,
      startedAt: row.startedAt,
      endedAt: row.endedAt ?? null,
      numTurns: row.numTurns,
      result: row.resultJson ?? null,
      idempotencyKey: row.idempotencyKey ?? null,
      requestHash: row.requestHash ?? null,
      source: row.source,
    };
  }
}
