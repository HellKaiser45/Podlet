import { For, Show, createEffect, createSignal, untrack, type JSX } from 'solid-js';
import { EditorPanel, ReadOnlyValue, type EditorMode } from '../editor/EditorPanel';
import { ConfirmDeleteDialog } from '../editor/ConfirmDeleteDialog';
import {
  loadSkills,
  readSkill,
  createSkill,
  updateSkill,
  deleteSkill,
  loadUsage,
  usedBy,
  type SkillDetail,
} from '../../stores/resources.store';

export interface SkillFormProps {
  name: string | null;
  /**
   * Open flag for surfaces that stay mounted (the dialog). Pass a getter when
   * it must be tracked. The form resets its state each time this is true.
   */
  open?: boolean | (() => boolean);
  initialMode?: EditorMode;
  onSaved?: (name: string) => void;
  onDeleted?: (name: string) => void;
  onCancelled?: () => void;
}

export interface SkillFormState {
  mode: () => EditorMode;
  error: () => string;
  body: () => JSX.Element;
  footer: () => JSX.Element;
}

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

/**
 * The skill form logic shared by the page column and the dialog, so both
 * surfaces are the same form. The caller decides the frame.
 */
export function createSkillForm(props: SkillFormProps): SkillFormState {
  const [mode, setMode] = createSignal<EditorMode>(
    props.initialMode ?? (props.name ? 'view' : 'create'),
  );
  const [skillName, setSkillName] = createSignal<string | null>(props.name ?? null);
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

  const load = async (name: string) => {
    const mine = ++readSeq;
    setLoading(true);
    const next = await readSkill(name);
    if (mine !== readSeq) return;
    setLoading(false);
    if (!next) {
      setMessage('could not read this skill');
      return;
    }
    setDetail(next);
    setDescription(next.description);
    setBody(next.body);
  };

  createEffect(() => {
    const openProp = props.open;
    const open = typeof openProp === 'function' ? openProp() : (openProp ?? true);
    const name = props.name ?? null;
    if (!open) return;
    untrack(() => {
      setSkillName(name);
      setMessage('');
      setReferences(null);
      setBusy(false);
      setDetail(null);
      setNameDraft('');
      setDescription('');
      setBody('');
      if (name) {
        setMode(props.initialMode ?? 'view');
      } else {
        setMode(props.initialMode ?? 'create');
        setBody(TEMPLATE);
      }
    });
    if (name) {
      void load(name);
      void loadUsage('skill', [name]);
    }
  });

  const save = async () => {
    if (busy()) return;
    const editing = mode() === 'edit';
    if (editing) {
      const name = skillName();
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
      props.onSaved?.(name);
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
    await load(name);
    setMode('view');
    props.onSaved?.(name);
  };

  const cancel = () => {
    setMessage('');
    if (mode() === 'create') {
      props.onCancelled?.();
      return;
    }
    setDescription(detail()?.description ?? '');
    setBody(detail()?.body ?? '');
    setMode('view');
  };

  const remove = async () => {
    const name = skillName();
    if (!name || busy()) return;
    setBusy(true);
    setMessage('');
    const result = await deleteSkill(name);
    setBusy(false);
    if (result.ok) {
      await loadSkills();
      props.onDeleted?.(name);
      return;
    }
    if (result.referencedBy && result.referencedBy.length > 0) {
      setReferences(result.referencedBy);
      return;
    }
    setMessage(result.error);
  };

  const removeWithCascade = async () => {
    const name = skillName();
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
    await loadSkills();
    props.onDeleted?.(name);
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
          <ReadOnlyValue label="Name" value={skillName() ?? ''} />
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
            value={(skillName() ? usedBy('skill', skillName() as string) : []).join(', ') || 'No agents'}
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

  return {
    mode,
    error: message,
    body: () => (
      <>
        {bodyPane()}
        <ConfirmDeleteDialog
          open={references() !== null}
          type="skill"
          name={skillName() ?? ''}
          referencedBy={references() ?? []}
          busy={busy()}
          onCancel={() => setReferences(null)}
          onConfirm={removeWithCascade}
        />
      </>
    ),
    footer,
  };
}

/** The page-column form: one panel, the fields inside the body scroller. */
export function SkillForm(props: SkillFormProps) {
  const form = createSkillForm(props);
  return (
    <EditorPanel
      type="skill"
      title={props.name ?? 'New skill'}
      mode={form.mode()}
      footer={form.footer()}
      error={form.error()}
    >
      {form.body()}
    </EditorPanel>
  );
}