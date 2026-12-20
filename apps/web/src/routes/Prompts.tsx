import { Show, onMount } from 'solid-js';
import { useSearchParams } from '@solidjs/router';
import { ResourcePage } from '../components/editor/ResourcePage';
import { EmptyDetail } from '../components/editor/EmptyDetail';
import { PromptEditor } from '../components/editor/PromptEditor';
import { LibraryTabs } from '../components/ui/LibraryTabs';
import { useResourceSelection } from '../hooks/useResourceSelection';
import { prompts, loadPrompts, loadUsage, usedByCount } from '../stores/resources.store';

export default function PromptsPage() {
  const [searchParams, setSearchParams] = useSearchParams<{ p?: string }>();

  onMount(() => {
    void (async () => {
      await loadPrompts();
      await loadUsage('prompt', prompts());
    })();
  });

  const selected = () => (searchParams.p ? searchParams.p : null);

  // The selection lives in `?p=`, so the hook writes through the router.
  const selection = useResourceSelection({
    selected,
    setSelected: (name) => setSearchParams({ p: name ?? '' }, { replace: true }),
  });

  return (
    <div class="flex h-full min-h-0 flex-col">
      <h1 class="sr-only">System prompts</h1>
      <LibraryTabs />
      <div class="flex min-h-0 flex-1 p-3">
        <ResourcePage
          type="prompt"
          title="System prompts"
          items={prompts().map((name) => ({ name }))}
          selected={selected()}
          onSelect={selection.select}
          onNew={selection.startNew}
          usageCount={(name) => usedByCount('prompt', name)}
        >
          <Show
            when={selection.shown()}
            fallback={
              <EmptyDetail
                type="prompt"
                label="System prompts"
                action="New system prompt"
                onNew={selection.startNew}
              />
            }
          >
            <PromptEditor
              name={selection.formName()}
              onSaved={(name) => selection.select(name)}
              onDeleted={() => selection.select(null)}
              onCancelled={() => selection.select(null)}
            />
          </Show>
        </ResourcePage>
      </div>
    </div>
  );
}
