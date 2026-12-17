import { Match, Switch, Show, createEffect, createSignal, type JSX } from 'solid-js';
import { EditorPanel, Field, ReadOnlyValue, type EditorMode } from './EditorPanel';
import { ConfirmDeleteDialog } from './ConfirmDeleteDialog';
import {
  promptContent,
  promptLoading,
  loadPrompt,
  createPrompt,
  updatePrompt,
  deletePrompt,
} from '../../stores/resources.store';

export interface PromptEditorProps {
  name: string | null;
  /** Forces the mode after a load; the render check uses it to reach Edit. */
  initialMode?: EditorMode;
  /**
   * Open flag for surfaces that stay mounted (the dialog). Pass a getter when
   * it must be tracked. The editor resets its state each time this is true.
   */
  open?: boolean | (() => boolean);
  onSaved?: (name: string) => void;
  onDeleted?: (name: string) => void;
  onModeChange?: (mode: EditorMode) => void;
  onCancelled?: () => void;
}

export interface PromptEditorState {
  mode: () => EditorMode;
  error: () => string;
  body: () => JSX.Element;
  footer: () => JSX.Element;
}

const withExtension = (name: string) => (name.endsWith('.md') ? name : `${name}.md`);

/**
 * The prompt logic shared by the page column and the dialog, so both surfaces
 * are the same editor. The caller decides the frame (EditorPanel or DialogShell).
 */
export function createPromptEditor(props: PromptEditorProps): PromptEditorState {
  const [mode, setMode] = createSignal<EditorMode>(
    props.initialMode ?? (props.name ? 'view' : 'create'),
  );
  const [promptName, setPromptName] = createSignal<string | null>(props.name ?? null);
  const [nameDraft, setNameDraft] = createSignal('');
  const [contentDraft, setContentDraft] = createSignal('');
  const [saving, setSaving] = createSignal(false);
  const [deleting, setDeleting] = createSignal(false);
  const [error, setError] = createSignal('');
  const [references, setReferences] = createSignal<string[] | null>(null);

  const changeMode = (next: EditorMode) => {
    setMode(next);
    props.onModeChange?.(next);
  };

  createEffect(() => {
    const openProp = props.open;
    const open = typeof openProp === 'function' ? openProp() : (openProp ?? true);
    const name = props.name ?? null;
    if (!open) return;
    // Snapshot the reactive prop here, inside the owning effect: reading it
    // from an event handler would create computations with no owner.
    setPromptName(name);
    setError('');
    setReferences(null);
    setSaving(false);
    setDeleting(false);
    setNameDraft('');
    setContentDraft('');
    if (name) {
      changeMode(props.initialMode ?? 'view');
      void loadPrompt(name);
    } else {
      changeMode(props.initialMode ?? 'create');
    }
  });

  /** The draft may only be seeded from a body that actually belongs to the prompt. */
  const canEdit = () => !promptLoading() && promptContent() !== null;

  const startEdit = () => {
    const content = promptContent();
    if (promptLoading() || content === null) return;
    setContentDraft(content);
    setError('');
    changeMode('edit');
  };

  const cancel = () => {
    const creating = mode() === 'create';
    setNameDraft('');
    setContentDraft('');
    setError('');
    if (creating) {
      props.onCancelled?.();
      return;
    }
    changeMode('view');
  };

  const canSaveCreate = () => {
    const trimmed = nameDraft().trim();
    return trimmed.length > 0 && trimmed !== '.md';
  };

  const save = async () => {
    if (saving()) return;
    const creating = mode() === 'create';
    const target = creating ? withExtension(nameDraft().trim()) : (promptName() ?? '');
    if (!target || target === '.md') return;
    setSaving(true);
    setError('');
    const result = creating ? await createPrompt(target, contentDraft()) : await updatePrompt(target, contentDraft());
    setSaving(false);
    if (!result.ok) {
      setError(result.error || 'Save failed');
      return;
    }
    changeMode('view');
    await loadPrompt(target);
    props.onSaved?.(target);
  };

  const remove = async () => {
    const name = promptName();
    if (!name || deleting()) return;
    setDeleting(true);
    setError('');
    const result = await deletePrompt(name);
    setDeleting(false);
    if (result.ok) {
      props.onDeleted?.(name);
      return;
    }
    if (result.referencedBy && result.referencedBy.length > 0) {
      setReferences(result.referencedBy);
      return;
    }
    setError(result.error || 'Delete failed');
  };

  const removeWithCascade = async () => {
    const name = promptName();
    if (!name || deleting()) return;
    setDeleting(true);
    setError('');
    const result = await deletePrompt(name, true);
    setDeleting(false);
    setReferences(null);
    if (!result.ok) {
      setError(result.error || 'Delete failed');
      return;
    }
    props.onDeleted?.(name);
  };

  const textarea = () => (
    <textarea
      class="w-full min-h-[320px] resize-none font-mono text-[13px] leading-relaxed bg-base-200 border border-base-content/10 rounded-[2px] p-3 focus:border-secondary focus:outline-none"
      aria-label="Content"
      value={contentDraft()}
      onInput={(e) => setContentDraft(e.currentTarget.value)}
      spellcheck={false}
    />
  );

  const body = () => (
    <>
      <Switch>
        <Match when={mode() === 'view'}>
          <div class="space-y-4">
            <ReadOnlyValue label="Name" value={promptName() ?? ''} />
            <Show
              when={!promptLoading()}
              fallback={<div class="text-[13px] text-base-content/65">—</div>}
            >
              <ReadOnlyValue label="Content" value={promptContent() ?? ''} />
            </Show>
          </div>
        </Match>
        <Match when={mode() === 'edit'}>
          <div class="flex h-full min-h-0 flex-col">{textarea()}</div>
        </Match>
        <Match when={mode() === 'create'}>
          <div class="flex h-full min-h-0 flex-col gap-2">
            <Field label="Name">
              <input
                class="input input-sm h-8 w-full rounded-[2px] bg-base-200 border border-base-content/10 text-[13px] focus:border-secondary focus:outline-none"
                aria-label="Name"
                value={nameDraft()}
                onInput={(e) => setNameDraft(e.currentTarget.value)}
                spellcheck={false}
              />
            </Field>
            {textarea()}
          </div>
        </Match>
      </Switch>
      <ConfirmDeleteDialog
        open={references() !== null}
        type="prompt"
        name={promptName() ?? ''}
        referencedBy={references() ?? []}
        busy={deleting()}
        onCancel={() => setReferences(null)}
        onConfirm={removeWithCascade}
      />
    </>
  );

  const footer = () => (
    <Switch>
      <Match when={mode() === 'view'}>
        {/*
          Never disabled while the request runs: a disabled trigger drops focus
          to <body>, and the delete dialog then has nothing to return it to.
          `remove()` already ignores a second click.
        */}
        <button
          type="button"
          class="btn btn-ghost btn-sm rounded-none text-error hover:bg-error/10"
          onClick={remove}
        >
          Delete
        </button>
        <button
          type="button"
          class="btn btn-ghost btn-sm rounded-none ml-auto text-secondary"
          disabled={!canEdit()}
          onClick={startEdit}
        >
          Edit
        </button>
      </Match>
      <Match when={mode() === 'edit' || mode() === 'create'}>
        <button type="button" class="btn btn-ghost btn-sm rounded-none ml-auto" onClick={cancel}>
          Cancel
        </button>
        <button
          type="button"
          class="btn btn-primary btn-sm rounded-none"
          disabled={saving() || (mode() === 'create' && !canSaveCreate())}
          onClick={save}
        >
          Save
        </button>
      </Match>
    </Switch>
  );

  return { mode, error, body, footer };
}

/** The page-column form: one panel, the prompt text inside the body scroller. */
export function PromptEditor(props: PromptEditorProps) {
  const editor = createPromptEditor(props);
  return (
    <EditorPanel
      type="prompt"
      title={props.name ?? 'New system prompt'}
      mode={editor.mode()}
      footer={editor.footer()}
      error={editor.error()}
    >
      {editor.body()}
    </EditorPanel>
  );
}