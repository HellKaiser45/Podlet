import { For, Show, createSignal } from 'solid-js';
import { PanelFrame } from '../ui/PanelFrame';
import { ResourceChip } from '../ui/Chip';
import { PlusIcon } from '../ui/icons/resource-icons';
import { PromptDialogContent } from '../editor/PromptDialogContent';
import { selectedAgent, updateAgentField } from '../../stores/agent-builder.store';
import { prompts } from '../../stores/resources.store';

/** The agent's System prompt panel: chip + picker + Add, never the prompt text. */
export function PromptSection() {
  const [open, setOpen] = createSignal(false);
  const [creating, setCreating] = createSignal(false);

  const assigned = () => selectedAgent()?.system_prompt ?? '';

  const openView = () => {
    setCreating(false);
    setOpen(true);
  };

  const openCreate = () => {
    setCreating(true);
    setOpen(true);
  };

  const assign = (name: string) => {
    if (name) void updateAgentField({ system_prompt: name });
  };

  const clear = () => {
    void updateAgentField({ system_prompt: '' });
  };

  const close = () => {
    setOpen(false);
    setCreating(false);
  };

  /** Cascade-deleting the assigned prompt must not leave a dangling reference. */
  const onDeleted = (name: string) => {
    const current = assigned();
    if (!current) return;
    const strip = (value: string) => (value.endsWith('.md') ? value.slice(0, -3) : value);
    if (strip(current) === strip(name)) void updateAgentField({ system_prompt: '' });
  };

  return (
    <PanelFrame type="prompt" title="System prompt" count={assigned() ? 1 : 0} empty={!assigned()}>
      <div class="flex flex-wrap items-center gap-2">
        <Show
          when={assigned()}
          fallback={
            <div class="flex h-[26px] items-center rounded-[4px] border border-dashed border-base-content/15 px-2 text-base-content/25">
              —
            </div>
          }
        >
          {(name) => (
            <ResourceChip type="prompt" name={name()} onEdit={openView} onRemove={clear} />
          )}
        </Show>
        <button
          type="button"
          class="btn btn-ghost btn-xs h-[26px] gap-1.5 rounded-none border border-dashed border-secondary/40 text-secondary"
          onClick={openCreate}
        >
          <PlusIcon class="size-3.5" aria-hidden="true" />
          Add
        </button>
      </div>

      <Show when={!assigned()}>
        <select
          class="select select-sm mt-2 h-8 w-full max-w-[240px] rounded-[2px] border border-base-content/10 bg-base-200 text-[11px]"
          aria-label="System prompt"
          value=""
          onChange={(e) => assign(e.currentTarget.value)}
        >
          <option value="">Select a system prompt</option>
          <For each={prompts()}>{(name) => <option value={name}>{name}</option>}</For>
        </select>
      </Show>

      <PromptDialogContent
        open={open()}
        name={creating() ? null : assigned() || null}
        onClose={close}
        onDeleted={onDeleted}
        assignToAgent={creating()}
      />
    </PanelFrame>
  );
}