import { For, Show, createEffect, createSignal } from 'solid-js';
import { DialogShell } from '../editor/DialogShell';
import { PlusIcon, TypeIcon, typeColorClass, type ResourceType } from '../ui/icons/resource-icons';

export interface PickerItem {
  name: string;
  hint?: string;
}

export interface AssignmentPickerProps {
  open: boolean;
  type: ResourceType;
  title: string;
  items: PickerItem[];
  emptyLabel: string;
  createLabel: string;
  onPick: (name: string) => void;
  onCreate: () => void;
  onClose: () => void;
}

/** One searchable "assign an existing resource" dialog, shared by every section. */
export function AssignmentPicker(props: AssignmentPickerProps) {
  const [query, setQuery] = createSignal('');

  createEffect(() => {
    if (props.open) setQuery('');
  });

  const filtered = () => {
    const q = query().trim().toLowerCase();
    if (!q) return props.items;
    return props.items.filter(
      (item) =>
        item.name.toLowerCase().includes(q) ||
        (item.hint ?? '').toLowerCase().includes(q),
    );
  };

  return (
    <DialogShell
      open={props.open}
      onClose={props.onClose}
      title={props.title}
      type={props.type}
      mode="create"
      footer={
        <button type="button" class="btn btn-ghost btn-sm rounded-none" onClick={props.onClose}>
          Cancel
        </button>
      }
    >
      <input
        type="search"
        class="input input-sm h-9 w-full rounded-[2px] border border-base-content/10 bg-base-200 font-mono text-[11px]"
        placeholder="Search"
        aria-label={`Search ${props.title.toLowerCase()}`}
        value={query()}
        onInput={(e) => setQuery(e.currentTarget.value)}
        spellcheck={false}
      />

      <div class="max-h-[45dvh] overflow-y-auto border border-base-content/10">
        <Show
          when={filtered().length > 0}
          fallback={
            <div class="px-3 py-2 text-[11px] text-base-content/40">
              {props.items.length === 0 ? props.emptyLabel : 'No matches'}
            </div>
          }
        >
          <For each={filtered()}>
            {(item) => (
              <button
                type="button"
                class="flex w-full items-center gap-2 border-b border-base-content/10 px-3 py-2 text-left text-[12px] last:border-b-0 hover:bg-base-200"
                onClick={() => props.onPick(item.name)}
              >
                <TypeIcon type={props.type} class={`size-4 shrink-0 ${typeColorClass(props.type)}`} />
                <span class="truncate">{item.name}</span>
                <Show when={item.hint}>
                  <span class="ml-auto max-w-[50%] truncate text-[10px] text-base-content/40">
                    {item.hint}
                  </span>
                </Show>
              </button>
            )}
          </For>
        </Show>
      </div>

      <button
        type="button"
        class="btn btn-ghost btn-sm h-9 justify-start gap-1.5 rounded-none border border-dashed border-secondary/40 text-[11px] text-secondary"
        onClick={props.onCreate}
      >
        <PlusIcon class="size-3.5" aria-hidden="true" />
        {props.createLabel}
      </button>
    </DialogShell>
  );
}