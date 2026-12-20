import Elysia, { t } from "elysia";
import AppContainer from "../runtime";
import { isCascade, referencedBy } from "../system/usage";

const NameParams = t.Object({ name: t.String() });

const CreateSkillBody = t.Object({
  name: t.String(),
  description: t.String(),
  body: t.String(),
});

const UpdateSkillBody = t.Object({
  description: t.Optional(t.String()),
  body: t.Optional(t.String()),
});

const INVALID_NAME_MESSAGE = "Invalid skill name";

const isInvalidNameError = (e: unknown): boolean =>
  e instanceof Error && e.message.startsWith("Invalid skill name");

const isNotFoundError = (e: unknown): boolean =>
  e instanceof Error && e.message.startsWith("Skill not found");

export const skillsRoutes = (container: AppContainer) =>
  new Elysia({ prefix: "/skills" })
    // GET all skills (name + description only)
    .get("/all", () => container.skillManager.list())

    // GET a single skill with its body and bundled files
    .get(
      "/:name",
      async ({ params, set }) => {
        try {
          return await container.skillManager.read(params.name);
        } catch (e: any) {
          if (isInvalidNameError(e)) {
            set.status = 400;
            return { error: INVALID_NAME_MESSAGE };
          }
          if (isNotFoundError(e)) {
            set.status = 404;
            return { error: e.message };
          }
          set.status = 500;
          return { error: e.message };
        }
      },
      { params: NameParams },
    )

    // GET the list of files bundled with a skill
    .get(
      "/:name/files",
      async ({ params, set }) => {
        try {
          const files = await container.skillManager.listFiles(params.name);
          return { name: params.name, files };
        } catch (e: any) {
          if (isInvalidNameError(e)) {
            set.status = 400;
            return { error: INVALID_NAME_MESSAGE };
          }
          if (isNotFoundError(e)) {
            set.status = 404;
            return { error: e.message };
          }
          set.status = 500;
          return { error: e.message };
        }
      },
      { params: NameParams },
    )

    // POST create a skill
    .post(
      "/",
      async ({ body, set }) => {
        try {
          const detail = await container.skillManager.create(
            body.name,
            body.description,
            body.body,
          );
          set.status = 201;
          return detail;
        } catch (e: any) {
          if (isInvalidNameError(e)) {
            set.status = 400;
            return { error: INVALID_NAME_MESSAGE };
          }
          if (e instanceof Error && e.message.startsWith("Skill already exists")) {
            set.status = 409;
            return { error: e.message };
          }
          set.status = 500;
          return { error: e.message };
        }
      },
      { body: CreateSkillBody },
    )

    // PUT update a skill (description and/or body; the name is immutable)
    .put(
      "/:name",
      async ({ params, body, set }) => {
        try {
          return await container.skillManager.update(params.name, body);
        } catch (e: any) {
          if (isInvalidNameError(e)) {
            set.status = 400;
            return { error: INVALID_NAME_MESSAGE };
          }
          if (isNotFoundError(e)) {
            set.status = 404;
            return { error: e.message };
          }
          set.status = 500;
          return { error: e.message };
        }
      },
      { params: NameParams, body: UpdateSkillBody },
    )

    // DELETE a skill
    .delete(
      "/:name",
      async ({ params, query, set }) => {
        // Existence check first: a missing skill must stay a 404, never a 409.
        try {
          await container.skillManager.read(params.name);
        } catch (e: any) {
          if (isInvalidNameError(e)) {
            set.status = 400;
            return { error: INVALID_NAME_MESSAGE };
          }
          if (isNotFoundError(e)) {
            set.status = 404;
            return { error: e.message };
          }
          set.status = 500;
          return { error: e.message };
        }

        // Route modules are also mounted with partial test containers.
        const agents = container.agentManager?.agents ?? {};
        const refs = referencedBy(agents, "skill", params.name);
        const cascade = isCascade(query.cascade);

        if (refs.length > 0 && !cascade) {
          set.status = 409;
          return {
            error: `Skill is used by ${refs.length} agent(s)`,
            referencedBy: refs,
          };
        }

        if (cascade) {
          for (const agentId of refs) {
            const agent = container.agentManager.agents[agentId];
            try {
              await container.agentManager.update(agentId, {
                skills: (agent?.skills ?? []).filter((s) => s !== params.name),
              });
            } catch (e) {
              console.warn(
                `[skills] failed to detach skill ${params.name} from agent ${agentId}`,
                e,
              );
            }
          }
        }

        try {
          await container.skillManager.delete(params.name);
          return cascade
            ? { success: true, detachedFrom: refs }
            : { success: true };
        } catch (e: any) {
          if (isInvalidNameError(e)) {
            set.status = 400;
            return { error: INVALID_NAME_MESSAGE };
          }
          if (isNotFoundError(e)) {
            set.status = 404;
            return { error: e.message };
          }
          set.status = 500;
          return { error: e.message };
        }
      },
      { params: NameParams, query: t.Object({ cascade: t.Optional(t.Boolean()) }) },
    );