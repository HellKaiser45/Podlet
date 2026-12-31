import type { AgentStackFrame, LiteLLMMessage } from '../types';

/**
 * Turn-scoped, in-memory registry of suspended subagent conversations.
 *
 * A subagent that cannot finish its task on its own calls `ask_parent`. Its
 * frame is frozen into one of these slots and the parent gets a short handle
 * for it (`d1`, `d2`, …). When the parent answers, the slot is taken
 * (in-flight), the answer is appended to the frozen history and the child
 * resumes exactly where it stopped. The slot lives only while the top-level
 * turn is still looping: `releaseRun` drops everything for the run.
 *
 * Nothing here touches the database or the filesystem. The module is pure so
 * the isolation rules (keys, handles, ambiguity) can be unit-tested on their
 * own.
 *
 * Keys are deliberately awkward to get wrong:
 *  - the slot is keyed by the CHILD FRAME ID (`frame.frame_id`), never by the
 *    agent id or the agent name: 12 parallel delegations to `agent_B` are 12
 *    distinct frames, so there is nothing to collide on;
 *  - the parent-facing handle is scoped to the PARENT FRAME ID, so a nested
 *    child that delegates itself gets its own `d1` namespace.
 */

/**
 * Deadlock safety net, not a product limit. A question that nobody answers
 * (a dropped parent, a vanished client) would otherwise sit in memory for the
 * life of the process. 30 minutes is longer than any real turn and shorter
 * than "forever": after it a `take()` fails with a clear error instead of
 * resuming stale history.
 */
export const DELEGATION_TTL_MS = 30 * 60_000;

/**
 * Memory guard, not a product limit. A child that finished its turn keeps its
 * conversation open for the rest of the turn so the parent can follow up
 * without restating the task. Nothing else bounds those finished conversations
 * (there is no cap on questions per conversation nor on open conversations per
 * run), so this keeps at most `MAX_ANSWERED` finished-but-open conversations
 * per run and evicts the oldest one past that. Eviction is silent: the parent
 * simply has one fewer conversation to follow up on.
 */
export const MAX_ANSWERED = 32;

/** Handles are `d1`, `d2`, … — one counter per parent frame. */
const HANDLE_PREFIX = 'd';

/** Longest question excerpt quoted in an ambiguity error. */
const EXCERPT_MAX = 80;

/** Where a conversation currently stands. */
export type DelegationState =
  /** Available to the parent: waiting for an answer, or finished and idle. */
  | 'open'
  /** Taken by the parent: the child is running again. A second take is refused. */
  | 'in-flight'
  /** Explicitly or invalidly ended. Kept as a tombstone so its handle can never silently restart. */
  | 'closed';

/** One suspended (or finished-but-open) child conversation. */
export interface ParkedConversation {
  /** Run this conversation belongs to; `releaseRun` drops slots by this. */
  runId: string;
  /** The frame that delegated the child. Owner of the handle namespace. */
  parentFrameId: string;
  /** Parent-facing alias, `d1`, `d2`, … unique per parent frame. */
  handle: string;
  /** The child's own frame id. The real key — never an agent id. */
  childFrameId: string;
  /** Agent the child runs as. Informational: never used as a key. */
  agentId: string;
  /** The frozen child frame. `frame.history` is the same array as `history`. */
  frame: AgentStackFrame;
  /** The frozen child history, including the assistant message carrying the question. */
  history: LiteLLMMessage[];
  /** The question the child asked. */
  question: string;
  /** Id of the tool call that carried the question (the answer becomes its result). */
  questionToolCallId?: string;
  state: DelegationState;
  /** True once the child finished its turn; the slot stays open for follow-up. */
  completed: boolean;
  /** How many questions this conversation has asked so far. Informational. */
  questions: number;
  /** epoch ms */
  createdAt: number;
  /** epoch ms; the TTL is measured from here. */
  updatedAt: number;
  closeReason?: string;
}

/** Why a delegation lookup was refused. Every one of these is a caller error, never a silent fresh start. */
export type DelegationErrorCode =
  | 'unknown-conversation'
  | 'conversation-in-flight'
  | 'conversation-closed'
  | 'conversation-expired'
  | 'conversation-exists'
  | 'ambiguous-conversation'
  | 'no-open-conversation';

export class DelegationMemoryError extends Error {
  constructor(
    public readonly code: DelegationErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'DelegationMemoryError';
  }
}

export interface ParkOptions {
  /** Run the conversation belongs to. Required: `releaseRun` needs it. */
  runId: string;
  /** Id of the tool call that asked. The answer is appended as its tool result. */
  questionToolCallId?: string;
  now?: number;
}

export interface ReparkOptions {
  questionToolCallId?: string;
  now?: number;
}

export interface TakeOptions {
  /**
   * Narrow the "no handle given" resolution to conversations with this agent.
   * Ignored when a handle is given: a handle is already unambiguous.
   */
  agentId?: string;
  now?: number;
}

function excerpt(question: string, max: number = EXCERPT_MAX): string {
  const flat = question.replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

export class DelegationMemory {
  /** childFrameId → slot. The only real key in the module. */
  private readonly slots = new Map<string, ParkedConversation>();
  /** parentFrameId → handle → childFrameId. The parent-facing index. */
  private readonly handleIndex = new Map<string, Map<string, string>>();
  /** parentFrameId → last handle number handed out (numbers are never reused). */
  private readonly handleCounters = new Map<string, number>();

  private readonly ttlMs: number;
  private readonly maxAnswered: number;

  constructor(options: { ttlMs?: number; maxAnswered?: number } = {}) {
    this.ttlMs = options.ttlMs ?? DELEGATION_TTL_MS;
    this.maxAnswered = options.maxAnswered ?? MAX_ANSWERED;
  }

  // -------------------------------------------------------------------------
  // Parking
  // -------------------------------------------------------------------------

  /**
   * Store a child frame that ended its turn with a question. Returns the slot
   * with the handle the parent will be given.
   *
   * A frame that already has a live conversation must use `repark` instead:
   * parking twice would silently orphan the previous question.
   */
  park(frame: AgentStackFrame, question: string, options: ParkOptions): ParkedConversation {
    const parentFrameId = frame.parent_frame_id;
    if (!parentFrameId) {
      throw new Error('DelegationMemory.park: frame has no parent_frame_id — a top-level agent cannot ask a parent');
    }

    const existing = this.slots.get(frame.frame_id);
    if (existing && existing.state !== 'closed') {
      throw new DelegationMemoryError(
        'conversation-exists',
        `conversation ${existing.handle} for frame ${frame.frame_id} is already ${existing.state} — use repark() to ask again on the same handle`,
      );
    }
    // A closed tombstone for this frame id is dropped: the handle counter has
    // moved on, so the dead handle keeps failing to resolve instead of pointing
    // at fresh history.
    if (existing) this.drop(frame.frame_id);

    const now = options.now ?? Date.now();
    const handle = this.allocateHandle(parentFrameId);
    const frozen = this.freeze(frame);

    const slot: ParkedConversation = {
      runId: options.runId,
      parentFrameId,
      handle,
      childFrameId: frame.frame_id,
      agentId: frame.agent_id,
      frame: frozen,
      history: frozen.history,
      question,
      ...(options.questionToolCallId !== undefined ? { questionToolCallId: options.questionToolCallId } : {}),
      state: 'open',
      completed: false,
      questions: 1,
      createdAt: now,
      updatedAt: now,
    };

    this.slots.set(slot.childFrameId, slot);
    this.indexHandle(slot);
    return slot;
  }

  /**
   * The same child asked again on its existing handle: keep the handle and the
   * creation time, replace the frozen frame/history and the question.
   */
  repark(frame: AgentStackFrame, question: string, options: ReparkOptions = {}): ParkedConversation {
    const slot = this.slots.get(frame.frame_id);
    if (!slot) {
      throw new DelegationMemoryError(
        'unknown-conversation',
        `no conversation is parked for frame ${frame.frame_id} — park() must come before repark()`,
      );
    }
    if (slot.state === 'closed') {
      throw this.closedError(slot);
    }

    const now = options.now ?? Date.now();
    const frozen = this.freeze(frame);

    slot.frame = frozen;
    slot.history = frozen.history;
    slot.question = question;
    if (options.questionToolCallId !== undefined) slot.questionToolCallId = options.questionToolCallId;
    slot.state = 'open';
    slot.completed = false;
    slot.questions += 1;
    slot.updatedAt = now;
    return slot;
  }

  /**
   * Mark the child's turn as finished while keeping the conversation open: the
   * parent can follow up on the same handle for the rest of the turn. Applies
   * the `maxAnswered` retention guard for the run.
   *
   * Returns undefined when no slot is parked for this frame (a child that never
   * asked) — nothing to keep.
   */
  markCompleted(frame: AgentStackFrame, options: { now?: number } = {}): ParkedConversation | undefined {
    const slot = this.slots.get(frame.frame_id);
    if (!slot || slot.state === 'closed') return undefined;

    const now = options.now ?? Date.now();
    const frozen = this.freeze(frame);

    slot.frame = frozen;
    slot.history = frozen.history;
    slot.completed = true;
    // The child is idle again: the parent may act on the conversation.
    slot.state = 'open';
    slot.updatedAt = now;

    this.enforceAnsweredCap(slot.runId);
    return slot;
  }

  // -------------------------------------------------------------------------
  // Taking (the parent answers / follows up)
  // -------------------------------------------------------------------------

  /**
   * Claim a conversation for the parent and mark it in-flight.
   *
   * With a handle, that exact conversation is used. Without one, the call is
   * only resolved when exactly one conversation is open under the parent frame
   * (optionally narrowed to `options.agentId`); two or more is refused with an
   * ambiguity error that lists the handles so the model can pick one instead of
   * guessing.
   *
   * A handle that is in-flight, closed or past its TTL fails with a clear
   * error. It never falls back to a fresh conversation.
   */
  take(parentFrameId: string, handle?: string, options: TakeOptions = {}): ParkedConversation {
    const now = options.now ?? Date.now();

    if (handle !== undefined) {
      const childFrameId = this.handleIndex.get(parentFrameId)?.get(handle);
      const slot = childFrameId !== undefined ? this.slots.get(childFrameId) : undefined;
      if (!slot) {
        throw new DelegationMemoryError(
          'unknown-conversation',
          `unknown conversation handle "${handle}" under this parent frame`,
        );
      }
      return this.claim(slot, now);
    }

    const candidates = this.openUnder(parentFrameId, options.agentId);
    if (candidates.length === 0) {
      const scope = options.agentId ? ` for agent "${options.agentId}"` : '';
      throw new DelegationMemoryError(
        'no-open-conversation',
        `no open conversation${scope} under this parent frame — start a new delegation with task`,
      );
    }
    if (candidates.length > 1) {
      throw new DelegationMemoryError(
        'ambiguous-conversation',
        `${candidates.length} conversations are open under this parent frame — pass conversation=<handle> to pick one: ${candidates
          .map(slot => `${slot.handle}${slot.completed ? ' (finished)' : ''}: "${excerpt(slot.question)}"`)
          .join('; ')}`,
      );
    }
    return this.claim(candidates[0], now);
  }

  private claim(slot: ParkedConversation, now: number): ParkedConversation {
    if (this.isExpired(slot, now)) {
      this.drop(slot.childFrameId);
      throw new DelegationMemoryError(
        'conversation-expired',
        `conversation ${slot.handle} expired after ${Math.round(this.ttlMs / 60_000)} minutes — start a new delegation with task`,
      );
    }
    if (slot.state === 'closed') throw this.closedError(slot);
    if (slot.state === 'in-flight') {
      throw new DelegationMemoryError(
        'conversation-in-flight',
        `conversation ${slot.handle} is already in flight — wait for its result before answering it again`,
      );
    }

    slot.state = 'in-flight';
    // The child is running again, so a previously finished conversation is not
    // finished any more; `markCompleted` will set it again if it completes.
    slot.completed = false;
    slot.updatedAt = now;
    return slot;
  }

  // -------------------------------------------------------------------------
  // Closing, releasing, expiry
  // -------------------------------------------------------------------------

  /**
   * End a conversation, explicitly or because it became invalid. The slot is
   * kept as a tombstone so its handle fails with "closed" instead of
   * "unknown" — a parent that answers it is told what happened.
   */
  close(childFrameId: string, reason?: string): boolean {
    const slot = this.slots.get(childFrameId);
    if (!slot) return false;
    slot.state = 'closed';
    slot.updatedAt = Date.now();
    if (reason !== undefined) slot.closeReason = reason;
    return true;
  }

  /** Drop every slot (open, in-flight and tombstone) belonging to a run. */
  releaseRun(runId: string): number {
    const parents = new Set<string>();
    let removed = 0;
    for (const slot of [...this.slots.values()]) {
      if (slot.runId !== runId) continue;
      parents.add(slot.parentFrameId);
      this.drop(slot.childFrameId);
      removed++;
    }
    this.pruneCounters(parents);
    return removed;
  }

  /** Drop every slot that has gone untouched for longer than the TTL. */
  sweep(now: number = Date.now()): number {
    const parents = new Set<string>();
    let removed = 0;
    for (const slot of [...this.slots.values()]) {
      if (!this.isExpired(slot, now)) continue;
      parents.add(slot.parentFrameId);
      this.drop(slot.childFrameId);
      removed++;
    }
    this.pruneCounters(parents);
    return removed;
  }

  // -------------------------------------------------------------------------
  // Queries
  // -------------------------------------------------------------------------

  /** Read-only lookup by the child's frame id. */
  get(childFrameId: string): ParkedConversation | undefined {
    return this.slots.get(childFrameId);
  }

  /** True when this child finished its turn but its conversation is still open for follow-up. */
  isCompletedOpen(childFrameId: string): boolean {
    const slot = this.slots.get(childFrameId);
    return slot !== undefined && slot.state === 'open' && slot.completed;
  }

  /** Conversations the parent may act on, in handle order. */
  openUnder(parentFrameId: string, agentId?: string): ParkedConversation[] {
    const slots: ParkedConversation[] = [];
    for (const slot of this.slots.values()) {
      if (slot.parentFrameId !== parentFrameId) continue;
      if (slot.state !== 'open') continue;
      if (agentId !== undefined && slot.agentId !== agentId) continue;
      slots.push(slot);
    }
    return slots.sort((a, b) => this.handleNumber(a) - this.handleNumber(b));
  }

  /** Number of live slots, for one run or for the whole registry. */
  size(runId?: string): number {
    if (runId === undefined) return this.slots.size;
    let count = 0;
    for (const slot of this.slots.values()) {
      if (slot.runId === runId) count++;
    }
    return count;
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  /** Copy the frame so its history array cannot be shared with another slot. */
  private freeze(frame: AgentStackFrame): AgentStackFrame {
    return { ...frame, history: [...frame.history] };
  }

  private allocateHandle(parentFrameId: string): string {
    const next = (this.handleCounters.get(parentFrameId) ?? 0) + 1;
    this.handleCounters.set(parentFrameId, next);
    return `${HANDLE_PREFIX}${next}`;
  }

  private handleNumber(slot: ParkedConversation): number {
    return Number(slot.handle.slice(HANDLE_PREFIX.length)) || 0;
  }

  private indexHandle(slot: ParkedConversation): void {
    let handles = this.handleIndex.get(slot.parentFrameId);
    if (!handles) {
      handles = new Map<string, string>();
      this.handleIndex.set(slot.parentFrameId, handles);
    }
    handles.set(slot.handle, slot.childFrameId);
  }

  private drop(childFrameId: string): void {
    const slot = this.slots.get(childFrameId);
    if (!slot) return;
    this.slots.delete(childFrameId);
    const handles = this.handleIndex.get(slot.parentFrameId);
    if (handles) {
      handles.delete(slot.handle);
      if (handles.size === 0) this.handleIndex.delete(slot.parentFrameId);
    }
  }

  private pruneCounters(parentFrameIds: Set<string>): void {
    for (const parentFrameId of parentFrameIds) {
      if (this.handleIndex.has(parentFrameId)) continue;
      this.handleCounters.delete(parentFrameId);
    }
  }

  private isExpired(slot: ParkedConversation, now: number): boolean {
    return now - slot.updatedAt > this.ttlMs;
  }

  private closedError(slot: ParkedConversation): DelegationMemoryError {
    const why = slot.closeReason ? ` (${slot.closeReason})` : '';
    return new DelegationMemoryError(
      'conversation-closed',
      `conversation ${slot.handle} is closed${why} — start a new delegation with task`,
    );
  }

  /** Evict the oldest finished-but-open conversations of a run beyond the memory guard. */
  private enforceAnsweredCap(runId: string): void {
    const finished = [...this.slots.values()]
      .filter(slot => slot.runId === runId && slot.state === 'open' && slot.completed)
      .sort((a, b) => a.updatedAt - b.updatedAt || a.createdAt - b.createdAt);

    while (finished.length > this.maxAnswered) {
      const victim = finished.shift()!;
      this.drop(victim.childFrameId);
    }
  }
}
