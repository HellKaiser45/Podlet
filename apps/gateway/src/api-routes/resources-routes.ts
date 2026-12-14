import { Elysia, t } from 'elysia';
import AppContainer from '../runtime';
import { referencedBy, type ReferenceType } from '../system/usage';

/** The reference kinds `referencedBy` understands. */
const REFERENCE_TYPES: readonly ReferenceType[] = ['model', 'mcp', 'skill', 'prompt', 'agent'];

export default function resourcesRoutes(container: AppContainer) {
  return new Elysia({ prefix: '/resources' })
    // GET the agents that reference one resource. Delegates to the same
    // referencedBy the delete flows use, so the UI has no second copy of it.
    .get('/usage/:kind/:name', ({ params, set }) => {
      const kind = params.kind as ReferenceType;

      if (!REFERENCE_TYPES.includes(kind)) {
        set.status = 400;
        return { error: `unknown resource kind: ${params.kind}` };
      }

      return {
        kind,
        name: params.name,
        referencedBy: referencedBy(container.agentManager.agents, kind, params.name),
      };
    }, {
      params: t.Object({ kind: t.String(), name: t.String() }),
    });
}
