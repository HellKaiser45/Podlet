import { Elysia, t } from 'elysia';
import AppContainer from '../runtime';
import { referencedBy } from '../system/usage';

const AgentThinkingSchema = t.Optional(t.Union([
  t.Literal('default'),
  t.Literal('none'),
  t.Literal('low'),
  t.Literal('medium'),
  t.Literal('high'),
]));

const AgentGenerationFields = {
  size: t.Optional(t.String()),
  seconds: t.Optional(t.Number()),
  count: t.Optional(t.Number()),
  voice: t.Optional(t.String()),
};

/** Generation defaults; only meaningful when the agent's model is a generator. */
const AgentGenerationSchema = t.Optional(t.Object(AgentGenerationFields));

/** PUT: an explicit null clears the field (AgentsManager.update drops it). */
const AgentGenerationPatchSchema = t.Optional(t.Nullable(t.Object(AgentGenerationFields)));

/** True when `targetId` is anywhere in `rootId`'s subAgents tree (cycle-safe). */
function isInSubAgentTree(
  agents: Record<string, { subAgents?: string[] }>,
  rootId: string,
  targetId: string,
): boolean {
  const seen = new Set<string>();
  const stack = [...(agents[rootId]?.subAgents ?? [])];
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (id === targetId) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const child of agents[id]?.subAgents ?? []) stack.push(child);
  }
  return false;
}

/**
 * An active (running or suspended) stream blocks deleting/renaming `agentId`
 * only when its root agent is `agentId` or has `agentId` in its subAgents tree.
 */
function findBlockingStream(
  container: AppContainer,
  agentId: string,
): { runId: string; rootAgentId: string } | null {
  const agents = container.agentManager?.agents ?? {};
  for (const [runId, session] of Object.entries(container.eventManager)) {
    if (session.status !== 'running' && session.status !== 'suspended') continue;
    const rootAgentId = session.agentId;
    if (!rootAgentId) continue;
    if (rootAgentId === agentId || isInSubAgentTree(agents, rootAgentId, agentId)) {
      return { runId, rootAgentId };
    }
  }
  return null;
}

export default function agentsRoutes(container: AppContainer) {
  return new Elysia({ prefix: '/agents' })
    // GET all agents
    .get('/all', () => container.agentManager.agents)
    
    // GET single agent
    .get('/:agentId', ({ params, set }) => {
      const agent = container.agentManager.agents[params.agentId];
      if (!agent) {
        set.status = 404;
        return { error: 'Agent not found' };
      }
      return agent;
    })
    
    // GET agent's prompt text
    .get('/:agentId/prompt', async ({ params, set }) => {
      const agent = container.agentManager.agents[params.agentId];
      if (!agent) {
        set.status = 404;
        return { error: 'Agent not found' };
      }
      try {
        const prompt = await container.agentManager.getAgentprompt(params.agentId);
        return { content: prompt };
      } catch {
        set.status = 404;
        return { error: 'Prompt file not found' };
      }
    })
    
    // GET all available prompts
    .get('/prompts/list', async () => {
      return await container.agentManager.listPrompts();
    })
    
    // POST create agent
    .post('/', async (ctx) => {
      const { body, set } = ctx;
      try {
        const agent = await container.agentManager.create(body);
        set.status = 201;
        return agent;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (msg.startsWith('Invalid agent id')) {
          set.status = 400;
        } else {
          set.status = 409;
        }
        return { error: msg };
      }
    }, {
      body: t.Object({
        agentId: t.String(),
        agentDescription: t.String(),
        model: t.String(),
        system_prompt: t.String(),
        mcps: t.Optional(t.Array(t.String())),
        skills: t.Optional(t.Array(t.String())),
        subAgents: t.Optional(t.Array(t.String())),
        response_format: t.Optional(t.Record(t.String(), t.Any())),
        thinking: AgentThinkingSchema,
        generation: AgentGenerationSchema,
      })
    })
    
    // PUT update agent
    .put('/:agentId', async (ctx) => {
      const { params, body, set } = ctx;
      const newAgentId = body.agentId?.trim();
      if (newAgentId && newAgentId !== params.agentId) {
        const blocker = findBlockingStream(container, params.agentId);
        if (blocker) {
          set.status = 409;
          return {
            error: `Cannot rename agent '${params.agentId}' while a run of agent '${blocker.rootAgentId}' is active (stream ${blocker.runId}). Stop the run first.`,
          };
        }
      }
      try {
        return await container.agentManager.update(params.agentId, body);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (msg.startsWith('Agent already exists')) {
          set.status = 409;
        } else if (msg.startsWith('Invalid agent id')) {
          set.status = 400;
        } else if (msg.startsWith('Agent not found') || msg.startsWith('Agent file not found')) {
          set.status = 404;
        } else {
          // unexpected failures (e.g. Bun fs errors) can leak absolute server paths
          set.status = 500;
          return { error: 'Internal server error while updating agent' };
        }
        return { error: msg };
      }
    }, {
      body: t.Object({
        agentId: t.Optional(t.String()),
        agentDescription: t.Optional(t.String()),
        model: t.Optional(t.String()),
        system_prompt: t.Optional(t.String()),
        mcps: t.Optional(t.Array(t.String())),
        skills: t.Optional(t.Array(t.String())),
        subAgents: t.Optional(t.Array(t.String())),
        response_format: t.Optional(t.Record(t.String(), t.Any())),
        thinking: AgentThinkingSchema,
        generation: AgentGenerationPatchSchema,
      })
    })
    
    // DELETE agent
    .delete('/:agentId', async ({ params, set }) => {
      const blocker = findBlockingStream(container, params.agentId);
      if (blocker) {
        set.status = 409;
        return {
          error: `Cannot delete agent '${params.agentId}' while a run of agent '${blocker.rootAgentId}' is active (stream ${blocker.runId}). Stop the run first.`,
        };
      }
      const parents = referencedBy(container.agentManager.agents, 'agent', params.agentId);
      try {
        await container.agentManager.delete(params.agentId);
      } catch (e: any) {
        set.status = 404;
        return { error: e.message };
      }

      const removedFrom: string[] = [];
      for (const parentId of parents) {
        const parent = container.agentManager.agents[parentId];
        try {
          await container.agentManager.update(parentId, {
            subAgents: (parent?.subAgents ?? []).filter((id) => id !== params.agentId),
          });
          removedFrom.push(parentId);
        } catch (e) {
          console.warn(`[agents] failed to drop deleted sub-agent ${params.agentId} from ${parentId}`, e);
        }
      }

      return { success: true, removedFrom };
    })
}
