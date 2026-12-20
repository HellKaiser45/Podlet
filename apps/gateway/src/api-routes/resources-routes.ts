import { Elysia, t } from 'elysia';
import AppContainer from '../runtime';
import { referencedBy, type ReferenceType } from '../system/usage';

/** The reference kinds `referencedBy` understands. */
const REFERENCE_TYPES: readonly ReferenceType[] = ['model', 'mcp', 'skill', 'prompt', 'agent'];

/**
 * The one place both usage routes go through. `referencedBy` owns the per-kind
 * rules; this only fans it out over a list of names.
 */
const usageOf = (
  container: AppContainer,
  kind: ReferenceType,
  names: string[],
): Record<string, string[]> => {
  const out: Record<string, string[]> = {};
  for (const name of names) {
    out[name] = referencedBy(container.agentManager.agents, kind, name);
  }
  return out;
};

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
    })

    // POST the same answer for a whole page of resources at once:
    // `name -> referencing agent ids`. Same lookup, same 400 on an unknown kind.
    .post('/usage', ({ body, set }) => {
      const kind = body.kind as ReferenceType;

      if (!REFERENCE_TYPES.includes(kind)) {
        set.status = 400;
        return { error: `unknown resource kind: ${body.kind}` };
      }

      return usageOf(container, kind, body.names);
    }, {
      body: t.Object({ kind: t.String(), names: t.Array(t.String()) }),
      response: {
        200: t.Record(t.String(), t.Array(t.String())),
        400: t.Object({ error: t.String() }),
      },
    });
}
