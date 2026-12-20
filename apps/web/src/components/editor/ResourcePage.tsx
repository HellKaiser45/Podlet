import { For, Show, createSignal, type JSX } from 'solid-js';
import { PlusIcon, type ResourceType } from '../ui/icons/resource-icons';

const MARKER: Record<ResourceType, string> = {
  model: 'bg-primary',
  prompt: 'bg-secondary',
  skill: 'bg-success',
  mcp: 'bg-accent',
  subagent: 'bg-base-content/20',
};

export interface ResourcePageItem {
  name: string;
  status?: string;
}

export interface ResourcePageProps {
  type: ResourceType;
  title: string;
  items: ResourcePageItem[];
  selected: string | null;
  onSelect: (name: string | null) => void;
  onNew: () => void;
  usageCount?: (name: string) => number;
  tabs?: JSX.Element;
  row?: (item: ResourcePageItem) => JSX.Element;
  children?: JSX.Element;
}

/** List column + detail column (LAYOUT.md §2.2 / §2.6). Neither page-scrolls. */
export function ResourcePage(props: ResourcePageProps) {
  const [search, setSearch] = createSignal('');

  const filtered = () => {
    const q = search().trim().toLowerCase();
    if (!q) return props.items;
    return props.items.filter((item) => item.name.toLowerCase().includes(q));
  };

  const row = (item: ResourcePageItem) => (
    <button
      type="button"
      class={`flex h-11 w-full items-center gap-2 px-3 text-left text-xs md:h-9 ${
        props.selected === item.name ? 'bg-neutral' : 'hover:bg-neutral/50'
      }`}
      onClick={() => props.onSelect(item.name)}
    >
      <span class={`h-4 w-0.5 shrink-0 ${MARKER[props.type]}`} aria-hidden="true" />
      <span class="truncate">{item.name}</span>
      <Show when={item.status}>
        <span class="shrink-0 text-[10px] font-bold uppercase tracking-[0.14em] text-base-content/65">
          {item.status}
        </span>
      </Show>
      <Show when={props.usageCount}>
        <span
          class="ml-auto shrink-0 text-[11px] tabular-nums text-base-content/65"
          title={`Used by ${props.usageCount?.(item.name) ?? 0} agents`}
          aria-label={`Used by ${props.usageCount?.(item.name) ?? 0} agents`}
        >
          {props.usageCount?.(item.name) ?? 0}
        </span>
      </Show>
    </button>
  );

  return (
    <div class="flex h-full min-h-0 w-full">
      <div
        class={`${
          props.selected ? 'hidden md:flex' : 'flex'
        } w-full min-h-0 shrink-0 flex-col border-r border-base-content/10 md:w-[340px]`}
      >
        <div class="flex h-9 shrink-0 items-center justify-between px-3">
          <span class="text-[10px] font-bold uppercase tracking-[0.14em] text-base-content/80">
            {props.title}
          </span>
          <button
            type="button"
            class="btn btn-ghost btn-xs gap-1.5 rounded-none text-primary"
            onClick={() => props.onNew()}
          >
            <PlusIcon class="size-3.5" aria-hidden="true" />
            New
          </button>
        </div>

        {props.tabs}

        <div class="shrink-0 p-2">
          <input
            class="input input-sm h-8 w-full rounded-[2px] bg-base-200 border border-base-content/10 text-xs"
            aria-label="Search"
            placeholder={`Filter ${props.title.toLowerCase()}…`}
            value={search()}
            onInput={(e) => setSearch(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setSearch('');
            }}
            spellcheck={false}
          />
        </div>

        <div class="flex-1 min-h-0 overflow-y-auto">
          <Show when={filtered().length === 0 && search().trim() !== ''}>
            <div class="px-3 py-2 text-[11px] text-base-content/65">
              No {props.type} matches “{search().trim()}”
            </div>
          </Show>
          <For each={filtered()}>{(item) => (props.row ? props.row(item) : row(item))}</For>
        </div>
      </div>

      <div
        class={`${props.selected ? 'flex' : 'hidden md:flex'} flex-1 min-h-0 flex-col overflow-hidden`}
      >
        <Show when={props.selected}>
          <button
            type="button"
            class="flex h-11 shrink-0 items-center gap-2 border-b border-base-content/10 px-3 text-[10px] font-bold uppercase tracking-[0.14em] md:hidden"
            onClick={() => props.onSelect(null)}
          >
            ← Back
          </button>
        </Show>
        {props.children}
      </div>
    </div>
  );
}