import { Elysia, t } from 'elysia';
import AppContainer from '../runtime';

/** Provider tool names must be non-empty strings; anything else is a 400. */
function invalidProviderTools(tools: unknown): string | null {
  if (!Array.isArray(tools)) return null;
  for (const entry of tools) {
    if (typeof entry !== 'string' || entry.trim() === '') {
      return 'provider_tools entries must be non-empty strings';
    }
  }
  return null;
}

const capabilitiesSchema = t.Object({
  image: t.Boolean(),
  video: t.Boolean(),
  audio: t.Boolean(),
  file: t.Boolean(),
});

const providerToolsSchema = t.Array(t.String());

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
      const toolsError = invalidProviderTools(body.config.provider_tools);
      if (toolsError) {
        set.status = 400;
        return { error: toolsError };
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
          provider_tools: t.Optional(providerToolsSchema),
        })
      })
    })

    // PUT update model
    .put('/:name', async ({ params, body, set }) => {
      const toolsError = invalidProviderTools(body.provider_tools);
      if (toolsError) {
        set.status = 400;
        return { error: toolsError };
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
        provider_tools: t.Optional(providerToolsSchema),
      })
    })

    // DELETE model
    .delete('/:name', async ({ params, set }) => {
      try {
        await container.modelManager.delete(params.name);
        return { success: true };
      } catch (e: any) {
        set.status = 404;
        return { error: e.message };
      }
    })
}