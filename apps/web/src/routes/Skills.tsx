import { For, Show, createEffect, createSignal, onMount, untrack } from 'solid-js';
import { ResourcePage } from '../components/editor/ResourcePage';
import { EditorPanel, ReadOnlyValue, type EditorMode } from '../components/editor/EditorPanel';
import { ConfirmDeleteDialog } from '../components/editor/ConfirmDeleteDialog';
import { PlusIcon, TypeIcon } from '../components/ui/icons/resource-icons';
import {
  skills,
  loadSkills,
  readSkill,
  createSkill,
  updateSkill,
  deleteSkill,
  usageOf,
  type SkillDetail,
} from '../stores/resources.store';
import { loadAgents } from '../stores/agent-builder.store';

const NEW_KEY = '__new__';
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const INPUT =
  'input input-sm h-8 w-full rounded-[2px] bg-base-200 border border-base-content/10 font-mono text-[13px] focus:border-success focus:outline-none';
const LABEL = 'mb-1 block text-[10px] font-bold uppercase tracking-[0.16em] text-base-content/40';

/** The gateway writes the frontmatter itself, so the body is plain markdown. */
const TEMPLATE = `## When to use
Describe the situations this skill applies to.

## Steps
1. First step.
2. Second step.
`;

export default function SkillsPage() {
  const [creating, setCreating] = createSignal(false);
  const [selected, setSelected] = createSignal<string | null>(null);
  const [mode, setMode] = createSignal<EditorMode>('view');
  const [nameDraft, setNameDraft] = createSignal('');
  const [description, setDescription] = createSignal('');
  const [body, setBody] = createSignal('');
  const [detail, setDetail] = createSignal<SkillDetail | null>(null);
  const [loading, setLoading] = createSignal(false);
  const [message, setMessage] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const [references, setReferences] = createSignal<string[] | null>(null);

  /** Only the answer of the latest `read` may be stored. */
  let readSeq = 0;

  onMount(() => {
    void loadSkills();
    void loadAgents();
  });

  const shown = () => creating() || selected() !== null;
  const columnKey = () => (creating() ? NEW_KEY : selected());

  const load = async (name: string) => {
    const mine = ++readSeq;
    setLoading(true);
    const detail = await readSkill(name);
    if (mine !== readSeq) return;
    setLoading(false);
    if (!detail) {
      setMessage('could not read this skill');
      return;
    }
    setDetail(detail);
    setDescription(detail.description);
    setBody(detail.body);
  };

  createEffect(() => {
    const name = selected();
    const isNew = creating();
    untrack(() => {
      setMessage('');
      setReferences(null);
      setBusy(false);
      setDetail(null);
      setNameDraft('');
      setDescription('');
      setBody('');
      if (isNew) {
        setMode('create');
        setBody(TEMPLATE);
        return;
      }
      if (name) setMode('view');
    });
    if (!isNew && name) void load(name);
  });

  const select = (name: string | null) => {
    setCreating(false);
    setSelected(name);
  };

  const startNew = () => {
    setSelected(null);
    setReferences(null);
    setCreating(true);
  };

  const save = async () => {
    if (busy()) return;
    const editing = mode() === 'edit';
    if (editing) {
      const name = selected();
      if (!name) return;
      setBusy(true);
      setMessage('');
      const result = await updateSkill(name, { description: description(), body: body() });
      setBusy(false);
      if (!result.ok) {
        setMessage(result.error);
        return;
      }
      await load(name);
      setMode('view');
      return;
    }

    const name = nameDraft().trim();
    if (!NAME_RE.test(name)) {
      setMessage('name: lowercase letters, digits and -, starting with a letter or digit');
      return;
    }
    if (description().trim() === '') {
      setMessage('description is required');
      return;
    }
    setBusy(true);
    setMessage('');
    const result = await createSkill({
      name,
      description: description().trim(),
      body: body(),
    });
    setBusy(false);
    if (!result.ok) {
      setMessage(result.error);
      return;
    }
    await loadSkills();
    setCreating(false);
    setSelected(name);
  };

  const cancel = () => {
    setMessage('');
    if (mode() === 'create') {
      setCreating(false);
      setSelected(null);
      return;
    }
    setDescription(detail()?.description ?? '');
    setBody(detail()?.body ?? '');
    setMode('view');
  };

  const remove = async () => {
    const name = selected();
    if (!name || busy()) return;
    setBusy(true);
    setMessage('');
    const result = await deleteSkill(name);
    setBusy(false);
    if (result.ok) {
      setSelected(null);
      await loadSkills();
      return;
    }
    if (result.referencedBy && result.referencedBy.length > 0) {
      setReferences(result.referencedBy);
      return;
    }
    setMessage(result.error);
  };

  const removeWithCascade = async () => {
    const name = selected();
    if (!name || busy()) return;
    setBusy(true);
    setMessage('');
    const result = await deleteSkill(name, true);
    setBusy(false);
    setReferences(null);
    if (!result.ok) {
      setMessage(result.error);
      return;
    }
    setSelected(null);
    await loadSkills();
  };

  const bodyPane = () => (
    <Show
      when={mode() === 'view'}
      fallback={
        <div class="space-y-4">
          <Show when={mode() === 'create'}>
            <div>
              <span class={LABEL}>Name</span>
              <input
                class={INPUT}
                aria-label="Skill name"
                spellcheck={false}
                placeholder="webapp-testing"
                value={nameDraft()}
                onInput={(e) => setNameDraft(e.currentTarget.value)}
              />
            </div>
          </Show>
          <div>
            <span class={LABEL}>Description</span>
            <textarea
              class="textarea w-full rounded-[2px] bg-base-200 border border-base-content/10 text-[13px] focus:border-success focus:outline-none"
              aria-label="Description"
              rows="2"
              value={description()}
              onInput={(e) => setDescription(e.currentTarget.value)}
            />
          </div>
          <div class="flex min-h-0 flex-col">
            <span class={LABEL}>SKILL.md</span>
            <textarea
              class="textarea min-h-[320px] w-full resize-none rounded-[2px] bg-base-200 border border-base-content/10 font-mono text-[13px] leading-relaxed focus:border-success focus:outline-none"
              aria-label="SKILL.md body"
              spellcheck={false}
              value={body()}
              onInput={(e) => setBody(e.currentTarget.value)}
            />
          </div>
        </div>
      }
    >
      <Show
        when={!loading()}
        fallback={<div class="text-[13px] text-base-content/40">Loading…</div>}
      >
        <div class="space-y-4">
          <ReadOnlyValue label="Name" value={selected() ?? ''} />
          <ReadOnlyValue label="Description" value={detail()?.description ?? ''} />
          <div>
            <span class={LABEL}>Files</span>
            <Show
              when={(detail()?.files ?? []).length > 0}
              fallback={<div class="text-[13px] text-base-content/40">None</div>}
            >
              <div class="space-y-0.5 font-mono text-[13px]">
                <For each={detail()?.files ?? []}>
                  {(file) => <div class="break-all">{file}</div>}
                </For>
              </div>
            </Show>
          </div>
          <ReadOnlyValue label="SKILL.md" value={detail()?.body ?? ''} />
          <ReadOnlyValue
            label="Used by"
            value={
              (selected() ? usageOf('skill', selected() as string) : []).join(', ') || 'No agents'
            }
          />
        </div>
      </Show>
    </Show>
  );

  const footer = () => (
    <Show
      when={mode() === 'view'}
      fallback={
        <>
          <button type="button" class="btn btn-ghost btn-sm rounded-none ml-auto" onClick={cancel}>
            Cancel
          </button>
          <button
            type="button"
            class="btn btn-primary btn-sm rounded-none"
            disabled={busy()}
            onClick={save}
          >
            Save
          </button>
        </>
      }
    >
      <button
        type="button"
        class="btn btn-ghost btn-sm rounded-none text-error hover:bg-error/10"
        onClick={remove}
      >
        Delete
      </button>
      <button
        type="button"
        class="btn btn-ghost btn-sm rounded-none ml-auto text-success"
        disabled={loading() || detail() === null}
        onClick={() => setMode('edit')}
      >
        Edit
      </button>
    </Show>
  );

  return (
    <div class="flex h-full min-h-0 p-3">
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
          <EditorPanel
            type="skill"
            title={creating() ? 'New skill' : (selected() ?? '')}
            mode={mode()}
            footer={footer()}
            error={message()}
          >
            {bodyPane()}
          </EditorPanel>
        </Show>
      </ResourcePage>

      <ConfirmDeleteDialog
        open={references() !== null}
        type="skill"
        name={selected() ?? ''}
        referencedBy={references() ?? []}
        busy={busy()}
        onCancel={() => setReferences(null)}
        onConfirm={removeWithCascade}
      />
    </div>
  );
}