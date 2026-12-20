import { For, Show } from 'solid-js';
import { DialogShell } from './DialogShell';
import type { ResourceType } from '../ui/icons/resource-icons';

export interface ConfirmDeleteDialogProps {
  open: boolean;
  type: ResourceType;
  name: string;
  referencedBy: string[];
  busy?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

/**
 * One dialog, two variants (LAYOUT.md §2.4 / §2.5): the body appears only when
 * agents reference the item, and only the confirm label changes.
 */
export function ConfirmDeleteDialog(props: ConfirmDeleteDialogProps) {
  const hasRefs = () => props.referencedBy.length > 0;

  return (
    <DialogShell
      open={props.open}
      onClose={props.onCancel}
      busy={props.busy}
      title={`Delete "${props.name}"?`}
      type={props.type}
      mode="view"
      footer={
        <>
          <button
            type="button"
            class="btn btn-ghost btn-sm rounded-none"
            disabled={props.busy}
            onClick={() => props.onCancel()}
          >
            Cancel
          </button>
          <button
            type="button"
            class="btn btn-error btn-sm rounded-none max-w-[240px] text-left leading-tight"
            disabled={props.busy}
            onClick={() => props.onConfirm()}
          >
            {hasRefs() ? 'Remove from these agents and delete' : 'Delete'}
          </button>
        </>
      }
    >
      <Show when={hasRefs()}>
        <div class="space-y-1">
          <div class="text-[10px] font-bold uppercase tracking-[0.14em] text-error">
            Used by {props.referencedBy.length} agents
          </div>
          <For each={props.referencedBy}>
            {(agentId) => <div class="text-[11px] text-base-content/80">{agentId}</div>}
          </For>
        </div>
      </Show>
    </DialogShell>
  );
}