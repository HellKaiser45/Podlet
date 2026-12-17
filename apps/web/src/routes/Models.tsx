import { Show, onMount } from 'solid-js';
import { ResourcePage } from '../components/editor/ResourcePage';
import { EmptyDetail } from '../components/editor/EmptyDetail';
import { LibraryTabs } from '../components/ui/LibraryTabs';
import { ModelForm } from '../components/models/ModelForm';
import { useResourceSelection } from '../hooks/useResourceSelection';
import { models, selectedModelName, selectModel, loadModels } from '../stores/models.store';
import { loadUsage, usedByCount } from '../stores/resources.store';
import { loadAgents } from '../stores/agent-builder.store';

export default function ModelsPage() {
  onMount(() => {
    void loadAgents();
    void (async () => {
      await loadModels();
      await loadUsage('model', Object.keys(models()));
    })();
  });

  const selection = useResourceSelection({
    selected: selectedModelName,
    setSelected: selectModel,
  });

  return (
    <div class="flex h-full min-h-0 flex-col">
      <h1 class="sr-only">Models</h1>
      <LibraryTabs />
      <div class="flex min-h-0 flex-1 p-3">
        <ResourcePage
          type="model"
          title="Models"
          items={Object.entries(models()).map(([name, cfg]) => ({ name, status: cfg.provider }))}
          selected={selection.columnKey()}
          onSelect={selection.select}
          onNew={selection.startNew}
          usageCount={(name) => usedByCount('model', name)}
        >
          <Show
            when={selection.shown()}
            fallback={
              <EmptyDetail
                type="model"
                label="Models"
                action="New model"
                onNew={selection.startNew}
              />
            }
          >
            <ModelForm
              name={selection.formName()}
              onSaved={(name) => selection.select(name)}
              onDeleted={() => selectModel(null)}
              onCancelled={() => selection.select(null)}
            />
          </Show>
        </ResourcePage>
      </div>
    </div>
  );
}
