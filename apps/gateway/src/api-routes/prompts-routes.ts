import { Elysia, t } from 'elysia';
import AppContainer from '../runtime';
import { isCascade, referencedBy } from '../system/usage';

export default function promptsRoutes(container: AppContainer) {
  return new Elysia({ prefix: '/prompts' })
    // GET all prompt names
    .get('/all', async () => {
      return await container.promptManager.list();
    })
    
    // GET single prompt content
    .get('/:name', async ({ params, set }) => {
      try {
        const content = await container.promptManager.read(params.name);
        return { name: params.name, content };
      } catch (e: any) {
        set.status = 404;
        return { error: e.message };
      }
    })
    
    // POST create prompt
    .post('/', async ({ body, set }) => {
      try {
        await container.promptManager.create(body.name, body.content);
        set.status = 201;
        return { success: true };
      } catch (e: any) {
        set.status = 409;
        return { error: e.message };
      }
    }, {
      body: t.Object({
        name: t.String(),
        content: t.String(),
      })
    })
    
    // PUT update prompt
    .put('/:name', async ({ params, body, set }) => {
      try {
        await container.promptManager.update(params.name, body.content);
        return { success: true };
      } catch (e: any) {
        set.status = 404;
        return { error: e.message };
      }
    }, {
      body: t.Object({
        content: t.String(),
      })
    })
    
    // DELETE prompt
    .delete('/:name', async ({ params, query, set }) => {
      // Existence check first: a missing prompt must stay a 404, never a 409.
      try {
        await container.promptManager.read(params.name);
      } catch (e: any) {
        set.status = 404;
        return { error: e.message };
      }

      const refs = referencedBy(container.agentManager.agents, 'prompt', params.name);
      const cascade = isCascade(query.cascade);

      if (refs.length > 0 && !cascade) {
        set.status = 409;
        return { error: `System prompt is used by ${refs.length} agent(s)`, referencedBy: refs };
      }

      if (cascade) {
        for (const agentId of refs) {
          try {
            await container.agentManager.update(agentId, { system_prompt: '' });
          } catch (e) {
            console.warn(`[prompts] failed to detach prompt ${params.name} from agent ${agentId}`, e);
          }
        }
      }

      try {
        await container.promptManager.delete(params.name);
        return cascade ? { success: true, detachedFrom: refs } : { success: true };
      } catch (e: any) {
        set.status = 404;
        return { error: e.message };
      }
    }, {
      query: t.Object({ cascade: t.Optional(t.Boolean()) })
    })
}
