import { Elysia, sse, t } from 'elysia';
import { RunAgentInput, RunAgentInputSchema } from './types';
import AppContainer, { type LiveRunStatus, type RunStatusEvent } from './runtime';
import { EventType } from '@ag-ui/core';
import { AgentEventStream } from './stream_handler';
import { openapi } from '@elysiajs/openapi';
import agentsRoutes from './api-routes/agents-routes';
import modelsRoutes from './api-routes/models-routes';
import secretsRoutes from './api-routes/secrets-routes';
import mcpsRoutes from './api-routes/mcps-routes';
import transcribeRoutes from './api-routes/transcribe-routes';
import filesRoutes, { filesLimitsRoutes } from './api-routes/files-routes';
import { skillsRoutes } from "./api-routes/skills-routes";
import promptsRoutes from './api-routes/prompts-routes';
import resourcesRoutes from './api-routes/resources-routes';
import configRoutes from './api-routes/config-routes';
import networkRoutes from './api-routes/network-routes';
import cors from '@elysiajs/cors';
import { VirtualFileSystem } from './system/sandbox';
import { cliRoutes } from './cli/routes';
import { safeAppendEvent } from './cli/event-store';
import { mkdir } from 'node:fs/promises';
import { join } from 'path';
import { hostname } from 'node:os';
import { getNetworkInfo, loadOrCreateSecrets } from '@podlet/config';
import { createAuthGuard } from './auth';
import { loadOrCreateCert } from './tls';
import {
  STALE_BUILD_WARNING,
  defaultWebUiPaths,
  missingBuildMessage,
  resolveWebUiDir,
  uiBuildFreshness,
} from './ui-static';
/**
 * Transport idle timeout (seconds) for the HTTP server. Bun caps this at 255
 * and 0 disables it. The SSE heartbeat writes every 5s, so 255s cannot fire
 * during a legitimate long turn while leaving Bun's max headroom for stalls.
 */
const STREAM_IDLE_TIMEOUT_S = 255
/** A run that has emitted nothing for this long is abandoned. */
const REAP_IDLE_MS = 30 * 60 * 1000
/** How often the reaper sweeps the live sessions. */
const REAP_INTERVAL_MS = 5 * 60 * 1000
/** A tool may ignore its cancel signal; the cancel request must still answer. */
const CANCEL_WAIT_MS = 10_000
/** Keep-alive cadence for the run-status SSE, matching the chat stream. */
const RUN_STATUS_HEARTBEAT_MS = 5000

/** Map a session's internal status to the status the sidebar consumes. */
function sessionRunStatus(session: AgentEventStream): LiveRunStatus {
  if (session.status === 'running') return 'running'
  // 'suspended' is a run paused on a human approval, not a dead one.
  if (session.status === 'suspended') return 'awaiting_approval'
  return null
}

function isSessionTerminal(session: AgentEventStream): boolean {
  return session.status !== 'running' && session.status !== 'suspended'
}

/**
 * How the run list presents a run, derived from its live session. A run is
 * live exactly as long as its session is non-terminal, so an absent or
 * terminal session means "no run".
 */
function liveRunStatus(container: AppContainer, runId: string): LiveRunStatus {
  const session = container.eventManager[runId]
  if (!session) return null
  return sessionRunStatus(session)
}

/** Publish one run-status transition to every connected SSE subscriber. */
function emitRunStatus(container: AppContainer, runId: string, status: LiveRunStatus) {
  const event: RunStatusEvent = { runId, status, label: null }
  // Optional-chained so a minimal container in tests need not provide a bus.
  container.runStatusBus?.emit(event)
}

/**
 * finish() flips the session's status synchronously and is a no-op once
 * terminal, so whoever observes a live status just before calling it is the
 * single emitter for that transition. A concurrent cancel/finish therefore
 * produces exactly one terminal event, not two.
 */
async function finishAndEmit(
  container: AppContainer,
  runId: string,
  session: AgentEventStream,
  status: 'finished' | 'cancelled' | 'error',
) {
  const wasLive = !isSessionTerminal(session)
  await session.finish(status)
  if (wasLive) emitRunStatus(container, runId, null)
}

export function chatRoutes(container: AppContainer) {
  // One directory for every run's event log. Created once with the routes, so
  // a request only ever awaits an already-starting mkdir.
  const logDir = join(container.initConfig.podletDir, 'logs', 'agent-events')
  const logDirReady = mkdir(logDir, { recursive: true }).catch((err) => {
    console.error(`[chat] Failed to create agent event log directory ${logDir}:`, err)
  })

  // Runs outlive their SSE connection, so an abandoned run would otherwise sit
  // in memory forever: reap anything that went quiet too long.
  const reaper = setInterval(() => {
    for (const [runId, session] of Object.entries(container.eventManager)) {
      // A suspended run is waiting on a human approval: idle is not abandoned.
      // It keeps its entry until the decision POST resumes it or a cancel ends it.
      if (session.status === 'suspended') continue
      if (session.status !== 'running') {
        // The route deletes a terminal session; this covers losing that race.
        if (container.eventManager[runId] === session) delete container.eventManager[runId]
        continue
      }
      if (session.idleMs < REAP_IDLE_MS) continue

      console.warn(`[reaper] Reaping idle run ${runId} after ${Math.round(session.idleMs / 60000)}m`)
      session.cancel()
      void session.finish('error')
      // Only the reaper reaches here for a live session, so it owns the
      // terminal transition (cancel() may finish a suspended session itself).
      emitRunStatus(container, runId, null)
      if (container.eventManager[runId] === session) delete container.eventManager[runId]
    }
  }, REAP_INTERVAL_MS)
  // The reaper must never be a reason for the process to stay alive.
  ;(reaper as unknown as { unref?: () => void }).unref?.()

  return new Elysia()
    .post('/chat', async function* ({ body, set }) {
      const input = {
        threadId: body.threadId,
        runId: body.runId,
        parentRunId: body.parentRunId,
        message: body.message,
        attachmentIds: body.attachmentIds,
        references: body.references,
        agentId: body.agentId,
        decision: body.decision,
        generation: body.generation,
        headless: body.headless,
        approvalMode: body.approvalMode ?? container.initConfig.approvals,
        source: body.source,
        canClientAnswer: body.canClientAnswer,
      } satisfies RunAgentInput

      // Synchronous from here to the status transition: no await may separate
      // the guard from it, or two POSTs could both start the same run.
      const existing = container.eventManager[body.runId]
      if (existing && existing.status === 'running') {
        set.status = 409;
        return { message: "A stream is already active for this runId" };
      }

      let stream: AgentEventStream
      if (existing && existing.status === 'suspended') {
        // Resumed from an approval: same session, new turn. The previous turn's
        // events are dropped so an attached browser replays only this one.
        existing.reset()
        existing.setStatus('running')
        existing.agentId = body.agentId
        stream = existing
      } else {
        stream = new AgentEventStream(join(logDir, `${body.runId}.log`), 5000, body.agentId)
        container.eventManager[body.runId] = stream
      }

      // A fresh session started or a suspended one resumed: both are live now.
      emitRunStatus(container, body.runId, 'running')

      // The turn's first event is in the log before any subscriber can iterate
      // and before the agent runs, so a late client still sees its own turn.
      await logDirReady
      stream.push({
        AgentId: body.agentId,
        type: EventType.CUSTOM,
        name: 'TURN_STARTED',
        data: { message: body.message, agentId: body.agentId },
      });

      // No abort listener on request.signal: a client disconnect only detaches
      // this subscriber, the run keeps going and keeps its log.
      void (async () => {
        try {
          const frame = await container.orchestrator.executeAgent(input)
          if (frame.status === 'suspended') {
            // Paused for approval: the entry stays so the decision POST resumes it.
            const wasSuspended = stream.status === 'suspended'
            stream.setStatus('suspended')
            // setStatus no-ops on a terminal session, so emit only a real change.
            if (!wasSuspended && stream.status === 'suspended') {
              emitRunStatus(container, body.runId, 'awaiting_approval')
            }
            return
          }
          await finishAndEmit(
            container,
            body.runId,
            stream,
            stream.signal.aborted ? 'cancelled' : frame.status === 'error' ? 'error' : 'finished',
          )
        } catch (err) {
          // The rejection carries no terminal event of its own, unlike the loop's
          // own error path, so push one before finishing.
          const message = err instanceof Error ? err.message : 'Unknown orchestration error';
          stream.push({
            AgentId: body.agentId,
            type: EventType.RUN_ERROR,
            message,
          })
          await safeAppendEvent(container.eventStore, (input as { runRecordId?: string }).runRecordId, 'error', { message });
          await finishAndEmit(container, body.runId, stream, stream.signal.aborted ? 'cancelled' : 'error')
        } finally {
          // A suspended run keeps its entry: it will be resumed, not restarted.
          if (stream.status !== 'suspended' && container.eventManager[body.runId] === stream) {
            delete container.eventManager[body.runId];
          }
        }
      })();

      set.headers['Connection'] = 'keep-alive';
      set.headers['Cache-Control'] = 'no-cache';
      set.headers['X-Accel-Buffering'] = 'no';

      try {
        for await (const event of stream.iterate(0)) {
          yield sse({ data: event });
        }
      } catch (streamErr) {
        console.error('[route] Stream iteration error:', streamErr);
      }
    }, {
      body: RunAgentInputSchema,
    })
    .get('/chat/:runid/stream', async function* ({ params, set }) {
      const session = container.eventManager[params.runid]
      if (!session) {
        set.status = 404;
        return { message: `No active stream for runId: ${params.runid}` };
      }

      set.headers['Connection'] = 'keep-alive';
      set.headers['Cache-Control'] = 'no-cache';
      set.headers['X-Accel-Buffering'] = 'no';

      // Replays the whole retained log, then follows live. Losing this client
      // closes only this generator: the session and its entry are untouched.
      for await (const event of session.iterate(0)) {
        yield sse({ data: event })
      }
    })
    .post('/chat/:runid/cancel', async function ({ params, set }) {
      const session = container.eventManager[params.runid]
      if (!session) {
        set.status = 404;
        return { message: `No active run for runId: ${params.runid}` };
      }

      const statusBeforeCancel = session.status
      session.cancel()
      // A suspended session has no loop to settle it, so cancel() finishes it
      // synchronously and this request owns that terminal transition.
      if (statusBeforeCancel === 'suspended' && isSessionTerminal(session)) {
        emitRunStatus(container, params.runid, null)
      }
      // Race the finish: a tool that ignores the signal must not hang the request.
      await Promise.race([session.settled, Bun.sleep(CANCEL_WAIT_MS)])

      // A tool that ignored the cancel signal leaves the run loop going past the
      // grace window. Force the session terminal so the client's Stop is final
      // and cannot re-attach to a live run. finish() is a no-op if the loop
      // settled in time, and push() no-ops on a terminal session, so a late emit
      // from the still-running loop is safely dropped.
      const terminal = isSessionTerminal(session)
      if (!terminal) {
        await finishAndEmit(container, params.runid, session, 'cancelled')
        if (container.eventManager[params.runid] === session) {
          delete container.eventManager[params.runid]
        }
        return { status: 'cancelled', forced: true }
      }

      return { status: session.status, forced: false }
    })
    .get(`/history/:runid`, async function ({ params }) {
      return await container.historyManager.getByRunId(params.runid)
    })
    .get('runids', async function () {
      const runs = await container.historyManager.getAllRuns()
      return runs.map((run) => ({ ...run, status: liveRunStatus(container, run.runId) }))
    })
    .get('/runs/status', async function* ({ request, set }) {
      set.headers['Connection'] = 'keep-alive'
      set.headers['Cache-Control'] = 'no-cache'
      set.headers['X-Accel-Buffering'] = 'no'

      // Subscribe before snapshotting so a transition during the snapshot query
      // is queued rather than lost.
      const queue: RunStatusEvent[] = []
      let wake: (() => void) | null = null
      const unsubscribe = container.runStatusBus.subscribe((event) => {
        queue.push(event)
        if (wake) {
          const w = wake
          wake = null
          w()
        }
      })

      const onAbort = () => {
        if (wake) {
          const w = wake
          wake = null
          w()
        }
      }
      request.signal.addEventListener('abort', onAbort)

      try {
        // One DB read per connection, never per transition. Live runs come
        // from the session table; labels come from history where present.
        const history = await container.historyManager.getAllRuns()
        const labelByRunId = new Map(history.map((run) => [run.runId, run.label]))
        const snapshot = Object.entries(container.eventManager)
          .map(([runId, session]) => ({
            runId,
            status: sessionRunStatus(session),
            label: labelByRunId.get(runId) ?? null,
          }))
          .filter((run) => run.status !== null)

        yield sse({ data: { type: 'snapshot', runs: snapshot } })

        while (!request.signal.aborted) {
          while (queue.length) {
            const event = queue.shift()!
            yield sse({ data: { type: 'run_status', ...event } })
          }
          if (request.signal.aborted) break

          const outcome = await new Promise<'event' | 'heartbeat' | 'abort'>((resolve) => {
            let settled = false
            let timer: ReturnType<typeof setTimeout> | undefined
            const finish = (value: 'event' | 'heartbeat' | 'abort') => {
              if (settled) return
              settled = true
              if (timer) clearTimeout(timer)
              wake = null
              resolve(value)
            }
            timer = setTimeout(() => finish('heartbeat'), RUN_STATUS_HEARTBEAT_MS)
            wake = () => finish('event')
            if (request.signal.aborted) finish('abort')
          })

          if (outcome === 'heartbeat') {
            yield sse({ data: { type: 'heartbeat', timestamp: new Date().toISOString() } })
          }
        }
      } finally {
        request.signal.removeEventListener('abort', onAbort)
        unsubscribe()
      }
    })
    .patch('history/label/:runid', async ({ params, body, set }) => {
      const exists = await container.historyManager.exists(params.runid);
      if (!exists) {
        set.status = 404;
        return { message: `No history found for runId: ${params.runid}` };
      }

      await container.historyManager.setLabel(params.runid, body.label);
      return { success: true };
    }, {
      params: t.Object({ runid: t.String() }),
      body: t.Object({ label: t.String({ maxLength: 100 }) }),
    })
    .delete('chat/:runid', async ({ params }) => {
      console.log('deleting chat history for runId: ', params.runid)
      const exists = await container.historyManager.exists(params.runid);
      if (exists) await container.historyManager.deleteByRunId(params.runid)

      // Purge any suspended HIL frames for this run so they don't linger in SQLite
      await container.frameCRUD.deleteByRunId(params.runid)

      const virtualManager = new VirtualFileSystem(container.initConfig.podletDir, params.runid)
      try {
        await virtualManager.deleteFolder(params.runid)
      } catch (err) {
        // A missing folder must not fail the delete (e.g. chats that never wrote files)
        console.error(`Failed to delete folders for runId ${params.runid}:`, err)
      }
    })
}

export async function createServer(container: AppContainer, options: { serveUi?: boolean } = {}) {
  const corsOrigin = container.initConfig.corsOrigin;

  // Secrets live in <podletDir>/gateway.json (0600). Loaded once here; the core
  // secret is attached to the container so every Python-bound fetch can send it.
  const { token, coreSecret } = await loadOrCreateSecrets(container.initConfig.podletDir);
  container.initConfig.coreSecret = coreSecret;
  // The switch comes from `server.https` in the config file (resolved by
  // @podlet/config); `PODLET_HTTPS=1` — set by `podlet serve --https` — is the
  // override.
  container.initConfig.https = container.initConfig.https === true || process.env.PODLET_HTTPS === '1';
  const net = getNetworkInfo(container.initConfig.port);
  const authGuard = createAuthGuard({
    token,
    hostname: hostname(),
    lanIps: net.lanUrls,
    publicUrl: container.initConfig.publicUrl,
  });
  // onRequest runs before route lookup, so it covers /* static, /api/*, /v1/*
  // and the SPA fallback alike. A returned Response short-circuits the request.
  const authPlugin = new Elysia().onRequest((ctx: any) => authGuard(ctx));

  // Existing container layout is /app/frontend/dist. The monorepo build lives
  // at apps/web/dist and is only mounted when the caller opts in (podlet --ui).
  const ui = await resolveWebUiDir(defaultWebUiPaths, { serveUi: options.serveUi === true });
  if (!ui.ok && ui.reason === 'missing') {
    // Serving no UI at all behind a 404 is the one thing --ui must never do:
    // name the missing build and the command that produces it, then stop.
    process.stderr.write(`${missingBuildMessage(ui.expected)}\n`);
    process.exit(1);
  }
  // Only the monorepo build has its sources on disk next to it. A build that
  // predates them is served as-is, but never silently.
  if (ui.ok && ui.origin === 'monorepo' && (await uiBuildFreshness()) === 'stale') {
    process.stderr.write(`${STALE_BUILD_WARNING}\n`);
  }

  const api = new Elysia({ prefix: '/api' })
    .onRequest(({ request, set }) => {
      const start = Date.now();
      return () => {
        const ms = Date.now() - start;
        console.log(`[Request] ${request.method} ${new URL(request.url).pathname} ${set.status} ${ms}ms`);
      };
    })
    .use(openapi({
      documentation: {
        info: { title: 'Podlet API', version: '0.1.0' },
        servers: [{ url: `http://localhost:${container.initConfig.port}` }],
      }
    }))
    .use(cors({ origin: corsOrigin }))
    .use(chatRoutes(container))
    .use(agentsRoutes(container))
    .use(modelsRoutes(container))
    .use(secretsRoutes(container))
    .use(mcpsRoutes(container))
    .use(promptsRoutes(container))
    .use(resourcesRoutes(container))
    .use(filesRoutes(container))
    .use(filesLimitsRoutes())
    .use(skillsRoutes(container))
    .use(configRoutes(container))
    .use(networkRoutes(container))
    .use(transcribeRoutes(container));

  const v1 = cliRoutes(container);

  const app = new Elysia().use(authPlugin).use(api).use(v1);

  if (ui.ok) {
    const { dir, indexHtml } = ui;
    app.get('/*', async ({ params }) => {
      const path = params['*'];
      // Serve real static assets (files with extensions)
      if (path && path.includes('.')) {
        const file = Bun.file(`${dir}/${path}`);
        if (await file.exists()) return file;
      }
      // SPA fallback: serve index.html for all routes
      return new Response(Bun.file(indexHtml), {
        headers: { 'Content-Type': 'text/html' }
      });
    });
  }

  // The TLS listener must be a second .listen() on this same instance (not a
  // Bun.serve({ fetch: app.fetch })), because Elysia only populates
  // ctx.server inside its own listen(): the auth guard needs ctx.server.
  // requestIP to tell a loopback caller from a LAN one.
  app.listen({
    port: container.initConfig.port,
    hostname: container.initConfig.host,
    // Keep long-lived SSE streams from being cut by Bun's ~10s default.
    idleTimeout: STREAM_IDLE_TIMEOUT_S,
  });

  if (container.initConfig.https) {
    const tlsHosts = net.hostname ? [net.hostname] : [];
    const tlsIps = net.lanUrls
      .map((url) => {
        try {
          return new URL(url).hostname;
        } catch {
          return url;
        }
      })
      // Only real addresses belong in an IP SAN; a name goes in the DNS list.
      .filter((host) => /^[0-9.]+$/.test(host) || host.includes(':'));
    const tls = await loadOrCreateCert(container.initConfig.podletDir, tlsHosts, tlsIps);
    app.listen({
      port: container.initConfig.port + 1,
      hostname: container.initConfig.host,
      idleTimeout: STREAM_IDLE_TIMEOUT_S,
      tls: { key: tls.key, cert: tls.cert },
    });
  }

  return app;
}

export async function cleanup(container: AppContainer) {
  await container.cleanup();
  process.exit(0);
}
