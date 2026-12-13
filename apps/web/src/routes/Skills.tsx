import { Show, createSignal, onMount } from 'solid-js';
import { ResourcePage } from '../components/editor/ResourcePage';
import { PlusIcon, TypeIcon } from '../components/ui/icons/resource-icons';
import { LibraryTabs } from '../components/ui/LibraryTabs';
import { SkillForm } from '../components/skills/SkillForm';
import { skills, loadSkills, usageOf } from '../stores/resources.store';
import { loadAgents } from '../stores/agent-builder.store';

const NEW_KEY = '__new__';

export default function SkillsPage() {
  const [creating, setCreating] = createSignal(false);
  const [selected, setSelected] = createSignal<string | null>(null);

  onMount(() => {
    void loadSkills();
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
          type="skill"
          title="Skills"
          items={skills().map((entry) => ({ name: entry.name, status: undefined }))}
          selected={columnKey()}
          onSelect={select}
          onNew={startNew}
          usageCount={(name) => usageOf('skill', name).length}
        >
          <Show
            when={shown()}
            fallback={
              <div class="flex flex-1 flex-col items-center justify-center gap-3">
                <TypeIcon type="skill" class="size-6 text-success" />
                <div class="text-[10px] font-bold uppercase tracking-[0.14em] text-base-content/40">
                  Skills
                </div>
                <button
                  type="button"
                  class="btn btn-ghost btn-xs gap-1.5 rounded-none border border-dashed border-success/40 text-success"
                  onClick={startNew}
                >
                  <PlusIcon class="size-3.5" aria-hidden="true" />
                  New skill
                </button>
              </div>
            }
          >
            <SkillForm
              name={formName()}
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