import { PlusIcon, TypeIcon, typeColorClass, type ResourceType } from '../ui/icons/resource-icons';

/** Dashed button accent per type (LAYOUT.md §5); literal strings so the scanner sees them. */
const ACCENT: Record<ResourceType, string> = {
  model: 'border-primary/40 text-primary',
  prompt: 'border-secondary/40 text-secondary',
  skill: 'border-success/40 text-success',
  mcp: 'border-accent/40 text-accent',
  subagent: 'border-base-content/40 text-base-content/70',
};

export interface EmptyDetailProps {
  type: ResourceType;
  /** Column heading, echoed as the empty-state label. */
  label: string;
  /** Wording of the "new" button, e.g. `New model`. */
  action: string;
  onNew: () => void;
}

/** Detail column when nothing is selected and nothing is being created. */
export function EmptyDetail(props: EmptyDetailProps) {
  return (
    <div class="flex flex-1 flex-col items-center justify-center gap-3">
      <TypeIcon type={props.type} class={`size-6 ${typeColorClass(props.type)}`} />
      <div class="text-[10px] font-bold uppercase tracking-[0.14em] text-base-content/65">
        {props.label}
      </div>
      <button
        type="button"
        class={`btn btn-ghost btn-xs gap-1.5 rounded-none border border-dashed ${ACCENT[props.type]}`}
        onClick={() => props.onNew()}
      >
        <PlusIcon class="size-3.5" aria-hidden="true" />
        {props.action}
      </button>
    </div>
  );
}
