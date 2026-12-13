import { Show, createSignal, onMount } from 'solid-js';
import { ResourcePage } from '../components/editor/ResourcePage';
import { PlusIcon, TypeIcon } from '../components/ui/icons/resource-icons';
import { LibraryTabs } from '../components/ui/LibraryTabs';
import { McpForm } from '../components/models/McpForm';
import { mcps, runningMcps, loadMcps, loadRunningMcps, usageOf } from '../stores/resources.store';
import { loadAgents } from '../stores/agent-builder.store';

const NEW_KEY = '__new__';

export default function McpsPage() {
  const [creating, setCreating] = createSignal(false);
  const [selected, setSelected] = createSignal<string | null>(null);

  onMount(() => {
    void loadMcps();
    void loadRunningMcps();
    void loadAgents();
  });

  const shown = () => creating() || selected() !== null;
  const columnKey = () => (creating() ? NEW_KEY : selected());
  const formName = () => (creating() ? null : selected());

  const select = (name: string | null) => {
    setCreating(false);
    setSelected(name);
  };

  const startNew = () => {
    setSelected(null);
    setCreating(true);
  };

  return (
    <div class="flex h-full min-h-0 flex-col">
      <LibraryTabs />
      <div class="flex min-h-0 flex-1 p-3">
        <ResourcePage
          type="mcp"
          title="MCPs"
          items={Object.entries(mcps()).map(([name, cfg]) => ({
            name,
            status: runningMcps()[name] ? 'Running' : cfg.command,
          }))}
          selected={columnKey()}
          onSelect={select}
          onNew={startNew}
          usageCount={(name) => usageOf('mcp', name).length}
        >
          <Show
            when={shown()}
            fallback={
              <div class="flex flex-1 flex-col items-center justify-center gap-3">
                <TypeIcon type="mcp" class="size-6 text-accent" />
                <div class="text-[10px] font-bold uppercase tracking-[0.14em] text-base-content/40">
                  MCPs
                </div>
                <button
                  type="button"
                  class="btn btn-ghost btn-xs gap-1.5 rounded-none border border-dashed border-accent/40 text-accent"
                  onClick={startNew}
                >
                  <PlusIcon class="size-3.5" aria-hidden="true" />
                  New MCP
                </button>
              </div>
            }
          >
            <McpForm
              name={formName()}
              showRuntime
              onSaved={(name) => {
                setCreating(false);
                setSelected(name);
              }}
              onDeleted={() => {
                setSelected(null);
              }}
              onCancelled={() => {
                setCreating(false);
                setSelected(null);
              }}
            />
          </Show>
        </ResourcePage>
      </div>
    </div>
  );
}