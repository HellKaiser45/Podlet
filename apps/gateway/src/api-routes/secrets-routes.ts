import { Elysia, t } from 'elysia';
import { keyNameForProvider } from '@podlet/types';
import AppContainer from '../runtime';
import { SecretsManager } from '../system/secrets';

/**
 * Which API key names are populated, and the one write path that can set one.
 * No response ever carries a value: GET returns booleans, PUT echoes the name.
 */
export default function secretsRoutes(container: AppContainer) {
  const secrets = new SecretsManager(container.initConfig.podletDir);

  return new Elysia({ prefix: '/secrets' })
    // GET which api_key_name entries are set. A model without an explicit
    // api_key_name is covered by the env var litellm itself reads for its
    // provider, so that derived name is what the UI reports.
    .get('/', async () => {
      const names = Object.values(container.modelManager.models)
        .map((model) =>
          model?.api_key_name
            ? model.api_key_name
            : keyNameForProvider(model?.provider ?? '')
        )
        .filter((name): name is string => typeof name === 'string' && name !== '_API_KEY');

      return { secrets: await secrets.list(names) };
    })

    // PUT set one secret
    .put('/:name', async ({ params, body, set }) => {
      try {
        await secrets.set(params.name, body.value);
        return { success: true, name: params.name };
      } catch (e: any) {
        set.status = 400;
        return { error: e?.message ?? 'Invalid secret' };
      }
    }, {
      body: t.Object({
        value: t.String(),
      }),
    });
}