import type { Agent } from "../types";

/** Agents store prompts as `name.md` while the URL usually carries `name`. */
const stripMd = (name: string): string =>
  name.endsWith(".md") ? name.slice(0, -3) : name;

export type ReferenceType = "model" | "mcp" | "skill" | "prompt" | "agent";

/**
 * Ids of the agents that reference `name` as `type`, sorted alphabetically.
 *
 * - model:  agent.model === name
 * - prompt: agent.system_prompt equals name (with or without the .md suffix)
 * - mcp:    agent.mcps includes name
 * - skill:  agent.skills includes name
 * - agent:  agent.subAgents includes name (i.e. the parents calling it)
 */
export function referencedBy(
  agents: Record<string, Agent>,
  type: ReferenceType,
  name: string,
): string[] {
  const ids: string[] = [];

  for (const [id, agent] of Object.entries(agents)) {
    let hit = false;
    switch (type) {
      case "model":
        hit = agent.model === name;
        break;
      case "prompt":
        hit =
          typeof agent.system_prompt === "string" &&
          agent.system_prompt.length > 0 &&
          stripMd(agent.system_prompt) === stripMd(name);
        break;
      case "mcp":
        hit = agent.mcps?.includes(name) ?? false;
        break;
      case "skill":
        hit = agent.skills?.includes(name) ?? false;
        break;
      case "agent":
        hit = agent.subAgents?.includes(name) ?? false;
        break;
    }
    if (hit) ids.push(id);
  }

  return ids.sort();
}

/** Elysia may hand over the raw query string, so accept both shapes. */
export const isCascade = (value: unknown): boolean =>
  value === true || value === "true";