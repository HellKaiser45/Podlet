import { sqliteTable, text, integer, uniqueIndex, primaryKey } from "drizzle-orm/sqlite-core";
import type { LiteLLMMessage, PendingApproval } from '../types';
import type { CliResultRecord, RunSource, RunState, WaitingFor } from '@podlet/types';

export const frames = sqliteTable('frames', {
  frameId: text('frame_id').notNull().primaryKey(),
  parentFrameId: text('parent_frame_id'),
  answeringToolCallId: text('answering_tool_call_id'),
  agentId: text('agent_id').notNull(),
  runId: text('run_id').notNull(),
  status: text('status').notNull(),
  history: text('history', { mode: 'json' }).$type<LiteLLMMessage[]>().notNull(),
  pendingApprovals: text('pending_approvals', { mode: 'json' }).$type<PendingApproval[]>().notNull(),
  createdAt: integer('created_at', { mode: 'timestamp' }).$defaultFn(() => new Date()),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).$defaultFn(() => new Date()),
});

export const run_history = sqliteTable('run_history', {
  runId: text('run_id').notNull().primaryKey(),
  history: text('history', { mode: 'json' }).$type<LiteLLMMessage[]>().notNull(),
  preview: text('preview'),
  label: text('label'),
  createdAt: integer('created_at', { mode: 'timestamp' }).$defaultFn(() => new Date()),
});

export const runs = sqliteTable('runs', {
  runId: text('run_id').notNull().primaryKey(),
  sessionId: text('session_id').notNull(),
  agentId: text('agent_id').notNull(),
  state: text('state').$type<RunState>().notNull(),
  waitingFor: text('waiting_for').$type<WaitingFor>(),
  startedAt: integer('started_at', { mode: 'timestamp' }).$defaultFn(() => new Date()).notNull(),
  endedAt: integer('ended_at', { mode: 'timestamp' }),
  numTurns: integer('num_turns').default(0).notNull(),
  resultJson: text('result_json', { mode: 'json' }).$type<CliResultRecord>(),
  idempotencyKey: text('idempotency_key'),
  requestHash: text('request_hash'),
  source: text('source').$type<RunSource>().notNull(),
}, (table) => [
  uniqueIndex('runs_idempotency_key_idx').on(table.idempotencyKey),
]);

export const runEvents = sqliteTable('run_events', {
  runId: text('run_id').notNull(),
  seq: integer('seq').notNull(),
  type: text('type').notNull(),
  payloadJson: text('payload_json').notNull(),
  createdAt: integer('created_at', { mode: 'timestamp' }).$defaultFn(() => new Date()).notNull(),
}, (table) => [
  primaryKey({ columns: [table.runId, table.seq] }),
]);


