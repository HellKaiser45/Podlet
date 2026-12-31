import { Show, createSignal, onMount } from 'solid-js';
import { ResourcePage } from '../components/editor/ResourcePage';
import { EmptyDetail } from '../components/editor/EmptyDetail';
import { LibraryTabs } from '../components/ui/LibraryTabs';
import { McpForm } from '../components/models/McpForm';
import { useResourceSelection } from '../hooks/useResourceSelection';
import {
  mcps,
  runningMcps,
  loadMcps,
  loadRunningMcps,
  loadUsage,
  usedByCount,
} from '../stores/resources.store';
import { loadAgents } from '../stores/agent-builder.store';

export default function McpsPage() {
  const [selected, setSelected] = createSignal<string | null>(null);

  onMount(() => {
    void loadAgents();
    void (async () => {
      await loadMcps();
      await loadRunningMcps();
      await loadUsage('mcp', Object.keys(mcps()));
    })();
  });

  const selection = useResourceSelection({ selected, setSelected });

  return (
    <div class="flex h-full min-h-0 flex-col">
      <h1 class="sr-only">MCPs</h1>
      <LibraryTabs />
      <div class="flex min-h-0 flex-1 p-3">
        <ResourcePage
          type="mcp"
          title="MCPs"
          items={Object.entries(mcps()).map(([name, cfg]) => ({
            name,
            status: runningMcps()[name]
              ? 'Running'
              : 'url' in cfg
                ? cfg.url
                : cfg.command,
          }))}
          selected={selection.columnKey()}
          onSelect={selection.select}
          onNew={selection.startNew}
          usageCount={(name) => usedByCount('mcp', name)}
        >
          <Show
            when={selection.shown()}
            fallback={
              <EmptyDetail type="mcp" label="MCPs" action="New MCP" onNew={selection.startNew} />
            }
          >
            <McpForm
              name={selection.formName()}
              showRuntime
              onSaved={(name) => selection.select(name)}
              onDeleted={() => setSelected(null)}
              onCancelled={() => selection.select(null)}
            />
          </Show>
        </ResourcePage>
      </div>
    </div>
  );
}
