import { Elysia, t } from 'elysia';
import AppContainer from '../runtime';
import {
  fetchCapabilities,
  getAllCapabilities,
  litellmModelId,
} from '../system/capabilities';

// The capabilities cache, the litellm id mapping and the discovery fetch live in
// system/capabilities.ts so the agent path can share them; these routes are
// only the HTTP surface over that module.
const CAPABILITIES_TTL_MS = 10 * 60 * 1000;

function capabilitiesCache(container: AppContainer) {
  const cache = new Map<string, { at: number; value: Awaited<ReturnType<typeof fetchCapabilities>> }>();
  const owner = container as AppContainer & { __capabilitiesCache?: typeof cache };
  if (!owner.__capabilitiesCache) owner.__capabilitiesCache = cache;
  return owner.__capabilitiesCache;
}

export default function modelsRoutes(container: AppContainer) {
  return new Elysia({ prefix: '/models' })
    // GET all models
    .get('/all', () => container.modelManager.models)

    // GET capabilities for all configured models (cached 10 min, ?refresh=1 bypasses)
    // NOTE: must be registered before `/:name` so the literal path wins.
    .get('/capabilities', async ({ query }) => {
      const refresh = query.refresh === '1' || query.refresh === 'true';
      return getAllCapabilities(container, refresh);
    })

    // GET capabilities for one model (id URL-encoded -- it contains a '/')
    .get('/capabilities/:modelId', async ({ params, query, set }) => {
      const modelId = decodeURIComponent(params.modelId);
      const refresh = query.refresh === '1' || query.refresh === 'true';
      // Accept either a configured model name or a raw litellm-prefixed id.
      // Cache under the *config name* when it matches one, so the list and
      // single-model routes share one cache entry instead of going stale
      // relative to each other.
      const config = container.modelManager.load(modelId);
      const target = config ? litellmModelId(container, modelId) : modelId;
      // Both a config name and a raw litellm id key the cache by the requested
      // id, so the list and single-model routes share one cache entry.
      const cacheKey = modelId;
      const cache = capabilitiesCache(container);
      const cached = cache.get(cacheKey);
      if (!refresh && cached && Date.now() - cached.at < CAPABILITIES_TTL_MS) {
        return cached.value;
      }
      const value = await fetchCapabilities(container, target);
      cache.set(cacheKey, { at: Date.now(), value });
      return value;
    })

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
        })
      })
    })

    // PUT update model
    .put('/:name', async ({ params, body, set }) => {
      try {
        const config = await container.modelManager.update(params.name, body);
        return { name: params.name, ...config };
      } catch (e: any) {
        set.status = 404;
        return { error: e.message };
      }
    }, {
      body: t.Object({
        provider: t.Optional(t.String()),
        model: t.Optional(t.String()),
        api_key_name: t.Optional(t.String()),
        temperature: t.Optional(t.Number()),
        base_url: t.Optional(t.String()),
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