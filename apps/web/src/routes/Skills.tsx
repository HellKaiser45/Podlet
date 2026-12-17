import { Show, createSignal, onMount } from 'solid-js';
import { ResourcePage } from '../components/editor/ResourcePage';
import { EmptyDetail } from '../components/editor/EmptyDetail';
import { LibraryTabs } from '../components/ui/LibraryTabs';
import { SkillForm } from '../components/skills/SkillForm';
import { useResourceSelection } from '../hooks/useResourceSelection';
import { skills, loadSkills, loadUsage, usedByCount } from '../stores/resources.store';
import { loadAgents } from '../stores/agent-builder.store';

export default function SkillsPage() {
  const [selected, setSelected] = createSignal<string | null>(null);

  onMount(() => {
    void loadAgents();
    void (async () => {
      await loadSkills();
      await loadUsage('skill', skills().map((entry) => entry.name));
    })();
  });

  const selection = useResourceSelection({ selected, setSelected });

  return (
    <div class="flex h-full min-h-0 flex-col">
      <h1 class="sr-only">Skills</h1>
      <LibraryTabs />
      <div class="flex min-h-0 flex-1 p-3">
        <ResourcePage
          type="skill"
          title="Skills"
          items={skills().map((entry) => ({ name: entry.name, status: undefined }))}
          selected={selection.columnKey()}
          onSelect={selection.select}
          onNew={selection.startNew}
          usageCount={(name) => usedByCount('skill', name)}
        >
          <Show
            when={selection.shown()}
            fallback={
              <EmptyDetail
                type="skill"
                label="Skills"
                action="New skill"
                onNew={selection.startNew}
              />
            }
          >
            <SkillForm
              name={selection.formName()}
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
