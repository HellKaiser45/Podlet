import { Elysia, sse, t } from 'elysia';
import { RunAgentInput, RunAgentInputSchema } from './types';
import AppContainer from './runtime';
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
import cors from '@elysiajs/cors';
import { VirtualFileSystem } from './system/sandbox';
import { mkdir } from 'node:fs/promises';
import { join } from 'path';

/** A run that has emitted nothing for this long is abandoned. */
const REAP_IDLE_MS = 30 * 60 * 1000
/** How often the reaper sweeps the live sessions. */
const REAP_INTERVAL_MS = 5 * 60 * 1000
/** A tool may ignore its cancel signal; the cancel request must still answer. */
const CANCEL_WAIT_MS = 10_000

/**
 * How the run list presents a run, derived from its live session. A run is
 * live exactly as long as its session is non-terminal, so an absent or
 * terminal session means "no run".
 */
function liveRunStatus(
  container: AppContainer,
  runId: string,
): 'running' | 'awaiting_approval' | null {
  const session = container.eventManager[runId]
  if (!session) return null
  if (session.status === 'running') return 'running'
  // 'suspended' is a run paused on a human approval, not a dead one.
  if (session.status === 'suspended') return 'awaiting_approval'
  return null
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
      if (session.status !== 'running' && session.status !== 'suspended') {
        // The route deletes a terminal session; this covers losing that race.
        if (container.eventManager[runId] === session) delete container.eventManager[runId]
        continue
      }
      if (session.idleMs < REAP_IDLE_MS) continue

      console.warn(`[reaper] Reaping idle run ${runId} after ${Math.round(session.idleMs / 60000)}m`)
      session.cancel()
      void session.finish('error')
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
        stream = existing
      } else {
        stream = new AgentEventStream(join(logDir, `${body.runId}.log`))
        container.eventManager[body.runId] = stream
      }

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
            stream.setStatus('suspended')
            return
          }
          await stream.finish(
            stream.signal.aborted ? 'cancelled' : frame.status === 'error' ? 'error' : 'finished',
          )
        } catch (err) {
          // The rejection carries no terminal event of its own, unlike the loop's
          // own error path, so push one before finishing.
          stream.push({
            AgentId: body.agentId,
            type: EventType.RUN_ERROR,
            message: err instanceof Error ? err.message : 'Unknown orchestration error',
          })
          await stream.finish(stream.signal.aborted ? 'cancelled' : 'error')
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

      session.cancel()
      // Race the finish: a tool that ignores the signal must not hang the request.
      await Promise.race([session.settled, Bun.sleep(CANCEL_WAIT_MS)])

      return { status: session.status }
    })
    .get(`/history/:runid`, async function ({ params }) {
      return await container.historyManager.getByRunId(params.runid)
    })
    .get('runids', async function () {
      const runs = await container.historyManager.getAllRuns()
      return runs.map((run) => ({ ...run, status: liveRunStatus(container, run.runId) }))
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

export async function createServer(container: AppContainer) {
  const corsOrigin = container.initConfig.corsOrigin;

  // Check if static frontend files exist
  let staticFrontend = false;
  try {
    const stat = await Bun.file('/app/frontend/dist/index.html').stat();
    staticFrontend = !!stat;
  } catch { }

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
    .use(transcribeRoutes(container));

  if (staticFrontend) {
    return new Elysia()
      .use(api)
      .get('/*', async ({ params }) => {
        const path = params['*'];
        // Serve real static assets (files with extensions)
        if (path && path.includes('.')) {
          const file = Bun.file(`/app/frontend/dist/${path}`);
          if (await file.exists()) return file;
        }
        // SPA fallback: serve index.html for all routes
        return new Response(Bun.file('/app/frontend/dist/index.html'), {
          headers: { 'Content-Type': 'text/html' }
        });
      })
      .listen({ port: container.initConfig.port, hostname: container.initConfig.host });
  }

  return api.listen({ port: container.initConfig.port, hostname: container.initConfig.host });
}

export async function cleanup(container: AppContainer) {
  await container.cleanup();
  process.exit(0);
}
