import { Elysia, t } from 'elysia';
import AppContainer from '../runtime';
import { validateRequestBody } from '../system/models';
import { isCascade, referencedBy } from '../system/usage';

const capabilitiesSchema = t.Object({
  image: t.Boolean(),
  video: t.Boolean(),
  audio: t.Boolean(),
  file: t.Boolean(),
});

export default function modelsRoutes(container: AppContainer) {
  return new Elysia({ prefix: '/models' })
    // GET all models
    .get('/all', () => container.modelManager.models)

    // GET single model
    .get('/:name', ({ params, set }) => {
      const model = container.modelManager.load(params.name);
      if (!model) {
        set.status = 404;
        return { error: 'Model not found' };
      }
      return { name: params.name, ...model };
    })

    // POST create model
    .post('/', async ({ body, set }) => {
      if (body.config.request_body !== undefined) {
        const requestBodyError = validateRequestBody(body.config.request_body);
        if (requestBodyError) {
          set.status = 422;
          return { error: requestBodyError };
        }
      }
      try {
        const config = await container.modelManager.create(body.name, body.config);
        set.status = 201;
        return { name: body.name, ...config };
      } catch (e: any) {
        set.status = 409;
        return { error: e.message };
      }
    }, {
      body: t.Object({
        name: t.String(),
        config: t.Object({
          provider: t.String(),
          model: t.String(),
          api_key_name: t.Optional(t.String()),
          temperature: t.Optional(t.Number()),
          base_url: t.Optional(t.String()),
          capabilities: t.Optional(capabilitiesSchema),
          request_body: t.Optional(t.Any()),
        })
      })
    })

    // PUT update model
    .put('/:name', async ({ params, body, set }) => {
      // An explicit null clears the field (see ModelsManager.update), so only a
      // real value is validated here.
      if (body.request_body !== undefined && body.request_body !== null) {
        const requestBodyError = validateRequestBody(body.request_body);
        if (requestBodyError) {
          set.status = 422;
          return { error: requestBodyError };
        }
      }
      try {
        const config = await container.modelManager.update(params.name, body);
        return { name: params.name, ...config };
      } catch (e: any) {
        set.status = 404;
        return { error: e.message };
      }
    }, {
      // Nullable: an explicit null is how the client clears a field. The
      // manager drops null keys after merging the patch.
      body: t.Object({
        provider: t.Optional(t.String()),
        model: t.Optional(t.String()),
        api_key_name: t.Optional(t.Nullable(t.String())),
        temperature: t.Optional(t.Nullable(t.Number())),
        base_url: t.Optional(t.Nullable(t.String())),
        capabilities: t.Optional(capabilitiesSchema),
        request_body: t.Optional(t.Nullable(t.Any())),
      })
    })

    // DELETE model
    .delete('/:name', async ({ params, query, set }) => {
      if (!container.modelManager.load(params.name)) {
        set.status = 404;
        return { error: 'Model not found' };
      }

      const refs = referencedBy(container.agentManager.agents, 'model', params.name);
      const cascade = isCascade(query.cascade);

      if (refs.length > 0 && !cascade) {
        set.status = 409;
        return { error: `Model is used by ${refs.length} agent(s)`, referencedBy: refs };
      }

      if (cascade) {
        for (const agentId of refs) {
          try {
            await container.agentManager.update(agentId, { model: '' });
          } catch (e) {
            console.warn(`[models] failed to detach model ${params.name} from agent ${agentId}`, e);
          }
        }
      }

      try {
        await container.modelManager.delete(params.name);
        return cascade ? { success: true, detachedFrom: refs } : { success: true };
      } catch (e: any) {
        set.status = 404;
        return { error: e.message };
      }
    }, {
      query: t.Object({ cascade: t.Optional(t.Boolean()) })
    })
}