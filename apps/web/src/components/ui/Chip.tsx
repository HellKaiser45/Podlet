import { Show } from 'solid-js';
import { EditIcon, RemoveIcon, TypeIcon } from './icons/resource-icons';
import { typeColorClass, type ResourceType } from './icons/resource-types';

/** Static per-type classes — Tailwind cannot build `border-${type}/40` at runtime. */
const CHIP_STYLES: Record<ResourceType, string> = {
  model: 'border-primary/40 bg-primary/5',
  prompt: 'border-secondary/40 bg-secondary/5',
  skill: 'border-success/40 bg-success/5',
  mcp: 'border-accent/40 bg-accent/5',
  subagent: 'border-neutral bg-neutral/40',
};

export interface ResourceChipProps {
  type: ResourceType;
  name: string;
  status?: string;
  onEdit?: () => void;
  onRemove?: () => void;
  class?: string;
}

/** One assignment: type icon, name, optional status, optional edit/remove. */
export function ResourceChip(props: ResourceChipProps) {
  return (
    <span
      class={`inline-flex h-[26px] items-center gap-1.5 rounded-[4px] border pl-1.5 pr-1 text-[11px] ${
        CHIP_STYLES[props.type]
      }${props.class ? ` ${props.class}` : ''}`}
    >
      <TypeIcon type={props.type} class={`size-4 shrink-0 ${typeColorClass(props.type)}`} />
      <span class="max-w-[200px] truncate">{props.name}</span>
      <Show when={props.status}>
        <span class="text-[9px] font-bold uppercase tracking-[0.1em] text-base-content/65">{props.status}</span>
      </Show>
      <Show when={props.onEdit}>
        <button
          type="button"
          class="btn btn-ghost btn-xs btn-square size-5 text-base-content/70"
          aria-label={`Edit ${props.name}`}
          onClick={() => props.onEdit?.()}
        >
          <EditIcon class="size-4" aria-hidden="true" />
        </button>
      </Show>
      <Show when={props.onRemove}>
        <button
          type="button"
          class="btn btn-ghost btn-xs btn-square size-5 text-base-content/65 hover:text-error"
          aria-label={`Remove ${props.name} from agent`}
          onClick={() => props.onRemove?.()}
        >
          <RemoveIcon class="size-4" aria-hidden="true" />
        </button>
      </Show>
    </span>
  );
}