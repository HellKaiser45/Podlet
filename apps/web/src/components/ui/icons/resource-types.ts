export type ResourceType = 'model' | 'prompt' | 'skill' | 'mcp' | 'subagent';

/** The five agent resource types, in the order LAYOUT.md §3.1 fixes the panels. */
export const RESOURCE_TYPES: readonly ResourceType[] = ['model', 'prompt', 'skill', 'mcp', 'subagent'];

const TYPE_COLOR_CLASS: Record<ResourceType, string> = {
  model: 'text-primary',
  prompt: 'text-secondary',
  skill: 'text-success',
  mcp: 'text-accent',
  subagent: 'text-base-content/70',
};

/** Colour map of LAYOUT.md §5: type → Tailwind text token. */
export function typeColorClass(type: ResourceType): string {
  return TYPE_COLOR_CLASS[type];
}