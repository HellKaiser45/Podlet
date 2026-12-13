import { Show, createSignal, onMount } from 'solid-js';
import { ResourcePage } from '../components/editor/ResourcePage';
import { PlusIcon, TypeIcon } from '../components/ui/icons/resource-icons';
import { LibraryTabs } from '../components/ui/LibraryTabs';
import { ModelForm } from '../components/models/ModelForm';
import {
  models,
  selectedModelName,
  selectModel,
  loadModels,
} from '../stores/models.store';
import { usageOf } from '../stores/resources.store';
import { loadAgents } from '../stores/agent-builder.store';

/** Placeholder for the mobile column switch while a new model is being written. */
const NEW_KEY = '__new__';

export default function ModelsPage() {
  const [creating, setCreating] = createSignal(false);

  onMount(() => {
    void loadModels();
    void loadAgents();
  });

  const selected = () => selectedModelName();
  const shown = () => creating() || selected() !== null;
  const columnKey = () => (creating() ? NEW_KEY : selected());
  const formName = () => (creating() ? null : selected());

  const select = (name: string | null) => {
    setCreating(false);
    selectModel(name);
  };

  const startNew = () => {
    selectModel(null);
    setCreating(true);
  };

  return (
    <div class="flex h-full min-h-0 flex-col">
      <LibraryTabs />
      <div class="flex min-h-0 flex-1 p-3">
        <ResourcePage
          type="model"
          title="Models"
          items={Object.entries(models()).map(([name, cfg]) => ({ name, status: cfg.provider }))}
          selected={columnKey()}
          onSelect={select}
          onNew={startNew}
          usageCount={(name) => usageOf('model', name).length}
        >
          <Show
            when={shown()}
            fallback={
              <div class="flex flex-1 flex-col items-center justify-center gap-3">
                <TypeIcon type="model" class="size-6 text-primary" />
                <div class="text-[10px] font-bold uppercase tracking-[0.14em] text-base-content/40">
                  Models
                </div>
                <button
                  type="button"
                  class="btn btn-ghost btn-xs gap-1.5 rounded-none border border-dashed border-primary/40 text-primary"
                  onClick={startNew}
                >
                  <PlusIcon class="size-3.5" aria-hidden="true" />
                  New model
                </button>
              </div>
            }
          >
            <ModelForm
              name={formName()}
              onSaved={(name) => {
                setCreating(false);
                selectModel(name);
              }}
              onDeleted={() => {
                selectModel(null);
              }}
              onCancelled={() => {
                setCreating(false);
                selectModel(null);
              }}
            />
          </Show>
        </ResourcePage>
      </div>
    </div>
  );
}