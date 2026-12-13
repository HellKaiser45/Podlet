import { Show, createSignal, onMount } from 'solid-js';
import { useSearchParams } from '@solidjs/router';
import { ResourcePage } from '../components/editor/ResourcePage';
import { PromptEditor } from '../components/editor/PromptEditor';
import { LibraryTabs } from '../components/ui/LibraryTabs';
import { PlusIcon, TypeIcon } from '../components/ui/icons/resource-icons';
import { prompts, loadPrompts, usageOf } from '../stores/resources.store';

export default function PromptsPage() {
  const [searchParams, setSearchParams] = useSearchParams<{ p?: string }>();
  const [creating, setCreating] = createSignal(false);

  onMount(() => {
    void loadPrompts();
  });

  const selected = () => (searchParams.p ? searchParams.p : null);

  const select = (name: string | null) => {
    setCreating(false);
    setSearchParams({ p: name ?? '' }, { replace: true });
  };

  const startNew = () => {
    setSearchParams({ p: '' }, { replace: true });
    setCreating(true);
  };

  return (
    <div class="flex h-full min-h-0 flex-col">
      <LibraryTabs />
      <div class="flex min-h-0 flex-1 p-3">
        <ResourcePage
          type="prompt"
          title="System prompts"
          items={prompts().map((name) => ({ name }))}
          selected={selected()}
          onSelect={select}
          onNew={startNew}
          usageCount={(name) => usageOf('prompt', name).length}
        >
          <Show
            when={creating() || selected()}
            fallback={
              <div class="flex flex-1 flex-col items-center justify-center gap-3">
                <TypeIcon type="prompt" class="size-6 text-secondary" />
                <div class="text-[10px] font-bold uppercase tracking-[0.14em] text-base-content/40">
                  System prompts
                </div>
                <button
                  type="button"
                  class="btn btn-ghost btn-xs gap-1.5 rounded-none border border-dashed border-secondary/40 text-secondary"
                  onClick={startNew}
                >
                  <PlusIcon class="size-3.5" aria-hidden="true" />
                  New system prompt
                </button>
              </div>
            }
          >
            <PromptEditor
              name={creating() ? null : selected()}
              onSaved={(name) => {
                setCreating(false);
                setSearchParams({ p: name }, { replace: true });
              }}
              onDeleted={() => {
                setCreating(false);
                setSearchParams({ p: '' }, { replace: true });
              }}
              onCancelled={() => {
                setCreating(false);
                setSearchParams({ p: '' }, { replace: true });
              }}
            />
          </Show>
        </ResourcePage>
      </div>
    </div>
  );
}