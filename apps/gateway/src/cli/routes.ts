import { Elysia, sse, t } from 'elysia';
import { randomUUIDv7 } from 'bun';
import { eq, inArray } from 'drizzle-orm';
import { join } from 'path';
import { mkdir } from 'node:fs/promises';
import { EventType } from '@ag-ui/core';
import type { ApprovalMode, CliEvent, CliResultRecord, RunSource, RunState } from '@podlet/types';
import type AppContainer from '../runtime';
import { AgentEventStream } from '../stream_handler';
import type { RunAgentInput, UserDecision } from '../types';
import { isTerminalRunState, type RunRecord } from './runs-store';
import { safeAppendEvent } from './event-store';
import { runs, runEvents, run_history } from '../db/schemas';
import type { createDB } from '../db/db';

/** Keep-alive cadence for the run event stream, matching the chat stream. */
const EVENTS_HEARTBEAT_MS = 5000;
/** A tool may ignore its cancel signal; the interrupt request must still answer. */
const CANCEL_WAIT_MS = 10_000;

const ApprovalModeSchema = t.Unsafe<ApprovalMode>(t.String());
const RunStateSchema = t.Unsafe<RunState>(t.String());

const UserDecisionSchema = t.Object({
  approved: t.Boolean(),
  feedback: t.Optional(t.String()),
});

/**
 * Elysia's sse() has no comment primitive, so a raw comment frame is yielded
 * as an object whose toSSE() produces `: comment\n\n`.
 */
function sseComment(comment: string) {
  return {
    sse: true,
    toSSE: () => `: ${comment}\n\n`,
  } as unknown as ReturnType<typeof sse>;
}

/** Presentation shape of a run: RunStatus fields plus the row identifiers. */
function toRunStatusView(record: RunRecord) {
  const base = {
    runId: record.runId,
    sessionId: record.sessionId,
    agentId: record.agentId,
    state: record.state,
    startedAt: record.startedAt,
    endedAt: record.endedAt,
    numTurns: record.numTurns,
    source: record.source,
  };
  switch (record.state) {
    case 'working':
      return { ...base, waitingFor: null, result: record.result ?? undefined };
    case 'blocked':
      return { ...base, waitingFor: record.waitingFor ?? 'permission', result: record.result ?? undefined };
    case 'done':
      return { ...base, result: record.result ?? undefined };
    case 'failed':
      return { ...base, error: record.result?.result ?? undefined, result: record.result ?? undefined };
    case 'stopped':
      return { ...base, result: record.result ?? undefined };
  }
}

function payloadHash(payload: unknown): string {
  return new Bun.CryptoHasher('sha256').update(JSON.stringify(payload)).digest('hex');
}

/**
 * The delete route needs raw table access to remove run_events rows; the runs
 * store keeps its drizzle handle private, so reach the same connection it owns.
 */
function dbFor(container: AppContainer): ReturnType<typeof createDB> {
  const store = container.runsStore as unknown as { db?: ReturnType<typeof createDB> };
  if (!store?.db) throw new Error('runs store database unavailable');
  return store.db;
}

/**
 * /v1 REST + SSE surface for CLI/API clients. Additive: the UI routes in
 * server.ts are untouched and share the same gateway state.
 */
export function cliRoutes(container: AppContainer) {
  const logDir = join(container.initConfig.podletDir, 'logs', 'agent-events');
  const logDirReady = mkdir(logDir, { recursive: true }).catch((err) => {
    console.error(`[cli] Failed to create agent event log directory ${logDir}:`, err);
  });

  const emitRunStatus = (sessionId: string, status: 'running' | 'awaiting_approval' | null) => {
    container.runStatusBus?.emit({ runId: sessionId, status, label: null });
  };

  /**
   * Run the orchestrator in the background for a CLI/API request, mirroring
   * the chat route's lifecycle so the event stream and run record settle the
   * same way as a UI turn.
   */
  const launchRun = async (input: RunAgentInput) => {
    const sessionId = input.runId;
    const existing = container.eventManager[sessionId];

    let stream: AgentEventStream;
    if (existing && existing.status === 'suspended') {
      existing.reset();
      existing.setStatus('running');
      existing.agentId = input.agentId;
      stream = existing;
    } else {
      stream = new AgentEventStream(join(logDir, `${sessionId}.log`), EVENTS_HEARTBEAT_MS, input.agentId);
      container.eventManager[sessionId] = stream;
    }

    emitRunStatus(sessionId, 'running');

    await logDirReady;
    stream.push({
      AgentId: input.agentId,
      type: EventType.CUSTOM,
      name: 'TURN_STARTED',
      data: { message: input.message, agentId: input.agentId },
    });

    void (async () => {
      try {
        const frame = await container.orchestrator.executeAgent(input);
        if (frame.status === 'suspended') {
          const wasSuspended = stream.status === 'suspended';
          stream.setStatus('suspended');
          if (!wasSuspended && stream.status === 'suspended') {
            emitRunStatus(sessionId, 'awaiting_approval');
          }
          return;
        }
        const wasLive = stream.status === 'running' || stream.status === 'suspended';
        await stream.finish(
          stream.signal.aborted ? 'cancelled' : frame.status === 'error' ? 'error' : 'finished',
        );
        if (wasLive) emitRunStatus(sessionId, null);
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Unknown orchestration error';
        stream.push({
          AgentId: input.agentId,
          type: EventType.RUN_ERROR,
          message,
        });
        await safeAppendEvent(container.eventStore, input.runRecordId, 'error', { message });
        // Settle the run row so an attached event stream can end.
        if (input.runRecordId) {
          try {
            const record = await container.runsStore.getRun(input.runRecordId);
            if (record && !isTerminalRunState(record.state)) {
              const result: CliResultRecord = {
                subtype: 'error_during_execution',
                isError: true,
                result: message,
                stopReason: 'error',
                numTurns: record.numTurns,
                usage: {},
              };
              await container.runsStore.transitionRun(record.runId, 'failed', { result });
              await safeAppendEvent(container.eventStore, record.runId, 'run_finished', {
                status: { state: 'failed', error: message, result },
                result,
              });
            }
          } catch (settleErr) {
            console.error('[cli] Failed to settle crashed run:', settleErr);
          }
        }
        const wasLive = stream.status === 'running' || stream.status === 'suspended';
        await stream.finish(stream.signal.aborted ? 'cancelled' : 'error');
        if (wasLive) emitRunStatus(sessionId, null);
      } finally {
        if (stream.status !== 'suspended' && container.eventManager[sessionId] === stream) {
          delete container.eventManager[sessionId];
        }
      }
    })();
  };

  return new Elysia({ prefix: '/v1' })
    .post('/runs', async ({ body, request, set }) => {
      const idempotencyKey = request.headers.get('idempotency-key');
      const fingerprint = {
        prompt: body.prompt,
        agentId: body.agentId ?? null,
        sessionId: body.sessionId ?? null,
        approvalMode: body.approvalMode ?? null,
        interactive: body.interactive ?? null,
      };
      const hash = payloadHash(fingerprint);

      if (idempotencyKey) {
        const existing = await container.runsStore.getRunByIdempotencyKey(idempotencyKey);
        if (existing) {
          if (existing.requestHash === hash) {
            set.headers['Idempotency-Replayed'] = 'true';
            set.status = 202;
            return { runId: existing.runId, sessionId: existing.sessionId };
          }
          set.status = 409;
          return { message: 'Idempotency-Key was already used with a different request payload' };
        }
      }

      const sessionId = body.sessionId ?? randomUUIDv7();
      const runId = randomUUIDv7();
      const agentId = body.agentId ?? 'default';
      const interactive = body.interactive === true;
      const source: RunSource = 'api';

      await container.runsStore.createRun({
        runId,
        sessionId,
        agentId,
        source,
        idempotencyKey: idempotencyKey ?? null,
        requestHash: hash,
      });

      const input: RunAgentInput = {
        threadId: sessionId,
        runId: sessionId,
        message: { role: 'user', content: body.prompt },
        agentId,
        headless: !interactive,
        approvalMode: body.approvalMode ?? container.initConfig.approvals,
        source,
        canClientAnswer: interactive,
        runRecordId: runId,
      };

      void launchRun(input).catch((err) => {
        console.error('[cli] Failed to launch run:', err);
      });

      set.status = 202;
      return { runId, sessionId };
    }, {
      body: t.Object({
        prompt: t.String(),
        agentId: t.Optional(t.String()),
        sessionId: t.Optional(t.String()),
        approvalMode: t.Optional(ApprovalModeSchema),
        interactive: t.Optional(t.Boolean()),
      }),
    })
    .get('/runs', async ({ query }) => {
      const limit = query.limit ? Number(query.limit) : 100;
      const records = await container.runsStore.listRunsFiltered({
        sessionId: query.sessionId,
        state: query.state,
        limit: Number.isFinite(limit) && limit > 0 ? Math.min(limit, 500) : 100,
      });
      return records.map(toRunStatusView);
    }, {
      query: t.Object({
        sessionId: t.Optional(t.String()),
        state: t.Optional(RunStateSchema),
        limit: t.Optional(t.String()),
      }),
    })
    .get('/runs/:id', async ({ params, set }) => {
      const record = await container.runsStore.getRun(params.id);
      if (!record) {
        set.status = 404;
        return { message: `Unknown run: ${params.id}` };
      }
      return toRunStatusView(record);
    }, {
      params: t.Object({ id: t.String() }),
    })
    .post('/runs/:id/decision', async ({ params, body, set }) => {
      const record = await container.runsStore.getRun(params.id);
      if (!record) {
        set.status = 404;
        return { message: `Unknown run: ${params.id}` };
      }
      if (record.state !== 'blocked') {
        set.status = 409;
        return { message: `Run ${params.id} is not blocked (state: ${record.state})` };
      }

      const input: RunAgentInput = {
        threadId: record.sessionId,
        runId: record.sessionId,
        message: { role: 'user', content: '' },
        agentId: record.agentId,
        decision: body.decision as Record<string, UserDecision>,
        headless: false,
        canClientAnswer: true,
        source: record.source,
      };

      void launchRun(input).catch((err) => {
        console.error('[cli] Failed to resume run:', err);
      });

      set.status = 202;
      return { runId: record.runId, sessionId: record.sessionId };
    }, {
      params: t.Object({ id: t.String() }),
      body: t.Object({
        decision: t.Record(t.String(), UserDecisionSchema),
      }),
    })
    .post('/runs/:id/interrupt', async ({ params, set }) => {
      const record = await container.runsStore.getRun(params.id);
      if (!record) {
        set.status = 404;
        return { message: `Unknown run: ${params.id}` };
      }

      const session = container.eventManager[record.sessionId];
      if (!session) {
        set.status = 404;
        return { message: `No active run for runId: ${params.id}` };
      }

      const statusBeforeCancel = session.status;
      session.cancel();
      if (statusBeforeCancel === 'suspended' && session.status !== 'running' && session.status !== 'suspended') {
        emitRunStatus(record.sessionId, null);
      }
      // Race the finish: a tool that ignores the signal must not hang the request.
      await Promise.race([session.settled, Bun.sleep(CANCEL_WAIT_MS)]);

      // A suspended run has no loop to write its terminal state; settle it here.
      if (statusBeforeCancel === 'suspended' && session.status !== 'running' && session.status !== 'suspended') {
        const latest = await container.runsStore.getRun(record.runId);
        if (latest && latest.state === 'blocked') {
          const result: CliResultRecord = {
            subtype: 'error_cancelled',
            isError: false,
            result: null,
            stopReason: 'cancelled',
            numTurns: latest.numTurns,
            usage: {},
          };
          try {
            await container.runsStore.transitionRun(latest.runId, 'stopped', { result });
            await safeAppendEvent(container.eventStore, latest.runId, 'run_finished', {
              status: { state: 'stopped', result },
              result,
            });
          } catch (err) {
            console.error('[cli] Failed to settle interrupted run:', err);
          }
        }
      }

      const terminal = session.status !== 'running' && session.status !== 'suspended';
      if (!terminal) {
        await session.finish('cancelled');
        if (container.eventManager[record.sessionId] === session) {
          delete container.eventManager[record.sessionId];
        }
        emitRunStatus(record.sessionId, null);
      }

      return { status: session.status };
    }, {
      params: t.Object({ id: t.String() }),
    })
    .get('/runs/:id/events', async function* ({ params, query, request, set }) {
      const record = await container.runsStore.getRun(params.id);
      if (!record) {
        set.status = 404;
        return { message: `Unknown run: ${params.id}` };
      }

      const parsedSince = Number(query.since ?? '0');
      const since = Number.isFinite(parsedSince) && parsedSince > 0 ? parsedSince : 0;

      set.headers['Connection'] = 'keep-alive';
      set.headers['Cache-Control'] = 'no-cache';
      set.headers['X-Accel-Buffering'] = 'no';

      const queue: CliEvent[] = [];
      let wake: (() => void) | null = null;
      const notify = () => {
        if (wake) {
          const w = wake;
          wake = null;
          w();
        }
      };
      const unsubscribe = container.eventStore.subscribe(params.id, (event) => {
        queue.push(event);
        notify();
      });
      const onAbort = () => notify();
      request.signal.addEventListener('abort', onAbort);

      let cursor = since;
      let firstCheck = true;

      try {
        // Replay stored events first, then follow live. Subscribing before the
        // replay read guarantees nothing appended in between is lost.
        const stored = await container.eventStore.readEventsSince(params.id, since);
        for (const event of stored) {
          if (event.seq <= cursor) continue;
          cursor = event.seq;
          yield sse({ data: event });
          if (event.type === 'run_finished') return;
        }

        while (!request.signal.aborted) {
          while (queue.length > 0) {
            const event = queue.shift()!;
            if (event.seq <= cursor) continue;
            cursor = event.seq;
            yield sse({ data: event });
            if (event.type === 'run_finished') return;
          }

          if (firstCheck) {
            firstCheck = false;
            const current = await container.runsStore.getRun(params.id);
            // A terminal run with no run_finished event (legacy rows) closes
            // after its replay instead of hanging.
            if (!current || isTerminalRunState(current.state)) return;
          }

          const outcome = await new Promise<'event' | 'timeout' | 'abort'>((resolve) => {
            let settled = false;
            let timer: ReturnType<typeof setTimeout> | undefined;
            const finish = (value: 'event' | 'timeout' | 'abort') => {
              if (settled) return;
              settled = true;
              if (timer) clearTimeout(timer);
              wake = null;
              resolve(value);
            };
            timer = setTimeout(() => finish('timeout'), EVENTS_HEARTBEAT_MS);
            wake = () => finish('event');
            if (request.signal.aborted) finish('abort');
          });

          if (outcome === 'abort') return;
          if (outcome === 'timeout') yield sseComment('heartbeat');
        }
      } finally {
        request.signal.removeEventListener('abort', onAbort);
        unsubscribe();
      }
    }, {
      params: t.Object({ id: t.String() }),
      query: t.Object({ since: t.Optional(t.String()) }),
    })
    .get('/sessions', async () => {
      const history = await container.historyManager.getAllRuns();
      return Promise.all(
        history.map(async (row) => {
          const latest = await container.runsStore.latestRunForSession(row.runId);
          return {
            id: row.runId,
            preview: row.preview,
            label: row.label,
            createdAt: row.createdAt,
            state: latest?.state ?? null,
            waitingFor: latest?.waitingFor ?? null,
            latestRunId: latest?.runId ?? null,
          };
        }),
      );
    })
    .get('/sessions/:id/export', async ({ params, set }) => {
      const exists = await container.historyManager.exists(params.id);
      if (!exists) {
        set.status = 404;
        return { message: `Unknown session: ${params.id}` };
      }

      const [history, runs, all] = await Promise.all([
        container.historyManager.getByRunId(params.id),
        container.runsStore.listRunsFiltered({ sessionId: params.id, limit: 500 }),
        container.historyManager.getAllRuns(),
      ]);
      const meta = all.find((row) => row.runId === params.id);
      return {
        id: params.id,
        preview: meta?.preview ?? null,
        label: meta?.label ?? null,
        createdAt: meta?.createdAt ?? null,
        history,
        runs: runs.map(toRunStatusView),
      };
    }, {
      params: t.Object({ id: t.String() }),
    })
    .delete('/sessions/:id', async ({ params, set }) => {
      const exists = await container.historyManager.exists(params.id);
      if (!exists) {
        set.status = 404;
        return { message: `Unknown session: ${params.id}` };
      }

      // Never delete unaccounted work: a session whose latest run is still
      // working or waiting on an approval is refused until it settles.
      const latest = await container.runsStore.latestRunForSession(params.id);
      if (latest && (latest.state === 'working' || latest.state === 'blocked')) {
        set.status = 409;
        return {
          message: `Session ${params.id} has a ${latest.state} run (${latest.runId}); interrupt it before deleting`,
        };
      }

      const sessionRuns = await container.runsStore.listRunsFiltered({ sessionId: params.id, limit: 500 });
      const runIds = sessionRuns.map((r) => r.runId);
      const db = dbFor(container);
      db.transaction((tx) => {
        if (runIds.length > 0) {
          tx.delete(runEvents).where(inArray(runEvents.runId, runIds)).run();
          tx.delete(runs).where(inArray(runs.runId, runIds)).run();
        }
        tx.delete(run_history).where(eq(run_history.runId, params.id)).run();
      });

      return { id: params.id, deletedRuns: runIds.length };
    }, {
      params: t.Object({ id: t.String() }),
    });
}

export default cliRoutes;
