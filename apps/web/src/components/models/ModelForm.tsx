import { Show, createEffect, createSignal, untrack, type JSX } from 'solid-js';
import { keyNameForProvider } from '@podlet/types';
import { EditorPanel, ReadOnlyValue, type EditorMode } from '../editor/EditorPanel';
import { ConfirmDeleteDialog } from '../editor/ConfirmDeleteDialog';
import ModelFields, {
  type Draft,
  emptyDraft,
  fromConfig,
  parseRequestBody,
} from './ModelFields';
import {
  models,
  loadModels,
  createModel,
  updateModel,
  deleteModel,
  detectModel,
  modelKind,
  type ModelPatch,
} from '../../stores/models.store';
import { fetchSecretStatus } from '../../stores/secrets.store';
import type { ModelConfig, ModelKind } from '../../stores/agent-builder.store';
import { loadUsage, usedBy } from '../../stores/resources.store';

export interface ModelFormProps {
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

export interface ModelFormState {
  mode: () => EditorMode;
  error: () => string;
  body: () => JSX.Element;
  footer: () => JSX.Element;
}

const NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const KEY_RE = /^[A-Z][A-Z0-9_]{0,63}$/;

/**
 * The model form logic shared by the page column and the dialog, so both
 * surfaces are the same form. The caller decides the frame (EditorPanel or
 * DialogShell).
 */
export function createModelForm(props: ModelFormProps): ModelFormState {
  const [mode, setMode] = createSignal<EditorMode>(
    props.initialMode ?? (props.name ? 'view' : 'create'),
  );
  const [modelName, setModelName] = createSignal<string | null>(props.name ?? null);
  const [nameDraft, setNameDraft] = createSignal('');
  const [draft, setDraft] = createSignal<Draft>(emptyDraft());
  const [hadCapabilities, setHadCapabilities] = createSignal(false);
  const [message, setMessage] = createSignal('');
  const [nameError, setNameError] = createSignal(false);
  const [saving, setSaving] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [keyStatus, setKeyStatus] = createSignal<Record<string, boolean>>({});
  const [references, setReferences] = createSignal<string[] | null>(null);
  const [autoKind, setAutoKind] = createSignal(false);
  const [manualKind, setManualKind] = createSignal(false);
  const [detectNull, setDetectNull] = createSignal(false);

  const config = (): ModelConfig | undefined => {
    const name = modelName();
    return name ? models()[name] : undefined;
  };

  const patch = (p: Partial<Draft>) => {
    const next = { ...draft(), ...p };
    setDraft(next);
    // A provider change with a model already typed is worth a fresh look.
    if (p.provider !== undefined && next.model.trim() !== '') {
      void runDetection(next);
    }
  };

  /**
   * Asks the gateway what the typed provider/model produce. The kind is only
   * applied while the user has not touched the TYPE control, and a stale reply
   * (model edited mid-flight) is dropped.
   */
  const runDetection = async (d: Draft) => {
    const provider = d.provider.trim();
    const model = d.model.trim();
    if (!provider || !model || manualKind()) return;
    const detected = await detectModel(provider, model, d.base_url.trim());
    if (manualKind()) return;
    const current = draft();
    if (current.provider.trim() !== provider || current.model.trim() !== model) return;
    if (detected.kind) {
      setDraft({ ...current, kind: detected.kind });
      setAutoKind(true);
      setDetectNull(false);
    } else {
      // `mode` string => litellm knows the model, it just is not a generator
      // (a chat model): nothing to hint about. `mode` null => no entry at all.
      setDetectNull(detected.mode === null);
    }
  };

  const setKind = (kind: ModelKind | 'chat') => {
    setManualKind(true);
    setAutoKind(false);
    setDetectNull(false);
    patch({ kind });
  };

  const kindHint = () =>
    detectNull()
      ? 'Unknown to LiteLLM. Leave as Chat, or pick a type if this model generates media.'
      : '';

  const refreshKeyStatus = async () => {
    setKeyStatus(await fetchSecretStatus());
  };

  createEffect(() => {
    const openProp = props.open;
    const open = typeof openProp === 'function' ? openProp() : (openProp ?? true);
    const name = props.name ?? null;
    if (!open) return;
    untrack(() => {
      setModelName(name);
      setMessage('');
      setNameError(false);
      if (name) void loadUsage('model', [name]);
      setReferences(null);
      setSaving(false);
      setBusy(false);
      setAutoKind(false);
      setManualKind(false);
      setDetectNull(false);
      if (name) {
        const cfg = models()[name];
        const next = fromConfig(cfg);
        setNameDraft(name);
        setHadCapabilities(!!cfg?.capabilities);
        setDraft(next);
        setMode(props.initialMode ?? 'view');
        // A model saved before TYPE existed: ask once so the editor opens on
        // the right kind. Nothing is written until the user saves.
        if (cfg && !cfg.kind) void runDetection(next);
      } else {
        setNameDraft('');
        setHadCapabilities(false);
        setDraft(emptyDraft());
        setMode(props.initialMode ?? 'create');
      }
    });
    void refreshKeyStatus();
  });

  const save = async () => {
    if (saving()) return;
    const wasEdit = mode() === 'edit';
    const name = wasEdit ? (modelName() ?? '') : nameDraft().trim();
    if (!wasEdit && !NAME_RE.test(name)) {
      setNameError(true);
      setMessage('name: 1-64 chars, letters, digits, - and _ only');
      return;
    }
    const d = draft();
    const provider = d.provider.trim();
    if (!provider || !d.model.trim()) {
      setMessage('provider and model are required');
      return;
    }

    // Only a variable that differs from the provider-derived one is worth
    // storing; litellm reads the derived one on its own otherwise.
    const override = d.api_key_name.trim();
    const derived = keyNameForProvider(provider);
    const hasOverride = override !== '' && override !== derived;
    if (hasOverride && !KEY_RE.test(override)) {
      setMessage('key variable must look like ALIBABA_API_KEY');
      return;
    }

    const body: ModelPatch = { provider, model: d.model.trim() };
    if (hasOverride) body.api_key_name = override;
    else if (wasEdit) body.api_key_name = null;

    const baseUrl = d.base_url.trim();
    if (baseUrl !== '') body.base_url = baseUrl;
    else if (wasEdit) body.base_url = null;

    const temp = d.temperature.trim();
    if (temp !== '' && !Number.isNaN(Number(temp))) body.temperature = Number(temp);
    else if (wasEdit) body.temperature = null;

    const anyCapability = Object.values(d.capabilities).some((v) => v === true);
    if (wasEdit ? anyCapability || hadCapabilities() : anyCapability) {
      body.capabilities = { ...d.capabilities };
    }

    // Chat is the stored absence: created without the field, cleared on edit.
    if (d.kind !== 'chat') body.kind = d.kind;
    else if (wasEdit) body.kind = null;

    const parsed = parseRequestBody(d.request_body);
    if (!parsed.ok) {
      setMessage(parsed.error);
      return;
    }
    if (parsed.value !== null) body.request_body = parsed.value;
    else if (wasEdit) body.request_body = null;

    setSaving(true);
    setMessage('');
    const result = wasEdit
      ? await updateModel(name, body)
      : await createModel(name, body as unknown as ModelConfig);
    setSaving(false);
    void refreshKeyStatus();
    if (!result.ok) {
      setMessage(result.error);
      return;
    }
    await loadModels();
    setMode('view');
    props.onSaved?.(name);
  };

  const cancel = () => {
    setMessage('');
    if (mode() === 'create') {
      props.onCancelled?.();
      return;
    }
    setMode('view');
  };

  const remove = async () => {
    const name = modelName();
    if (!name || busy()) return;
    setBusy(true);
    setMessage('');
    const result = await deleteModel(name);
    setBusy(false);
    if (result.ok) {
      await loadModels();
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
    const name = modelName();
    if (!name || busy()) return;
    setBusy(true);
    setMessage('');
    const result = await deleteModel(name, true);
    setBusy(false);
    setReferences(null);
    if (!result.ok) {
      setMessage(result.error);
      return;
    }
    await loadModels();
    props.onDeleted?.(name);
  };

  const keyVariable = () => {
    const cfg = config();
    if (!cfg) return '—';
    if (cfg.api_key_name) return cfg.api_key_name;
    const derived = cfg.provider ? keyNameForProvider(cfg.provider) : '';
    return derived || '—';
  };

  const inputs = () => {
    const caps = config()?.capabilities;
    if (!caps) return 'none';
    const flags = (['image', 'video', 'audio', 'file'] as const).filter((f) => caps[f]);
    return flags.length > 0 ? flags.join(', ') : 'none';
  };

  const body = () => (
    <Show
      when={mode() === 'view'}
      fallback={
        <ModelFields
          draft={draft()}
          patch={patch}
          nameDraft={nameDraft()}
          onNameInput={(value) => {
            setNameDraft(value);
            setNameError(false);
          }}
          nameError={nameError()}
          editing={mode() === 'edit'}
          keyStatus={keyStatus()}
          onKeySaved={refreshKeyStatus}
          autoKind={autoKind()}
          kindHint={kindHint()}
          onKindChange={setKind}
          onModelBlur={() => void runDetection(draft())}
        />
      }
    >
      <div class="space-y-4">
        <ReadOnlyValue label="Name" value={modelName() ?? ''} />
        <ReadOnlyValue label="Provider" value={config()?.provider ?? ''} />
        <ReadOnlyValue label="Model" value={config()?.model ?? ''} />
        <ReadOnlyValue
          label="Type"
          value={modelKind(config()) === 'chat' ? 'chat' : modelKind(config())}
        />
        <ReadOnlyValue label="API key variable" value={keyVariable()} />
        <Show when={keyVariable() !== '—'}>
          <div class="text-[10px] font-bold uppercase tracking-[0.14em] text-base-content/40">
            {keyStatus()[keyVariable()] ? 'Key set' : 'Key not set'}
          </div>
        </Show>
        <ReadOnlyValue
          label="Temperature"
          value={typeof config()?.temperature === 'number' ? String(config()?.temperature) : '—'}
        />
        <ReadOnlyValue label="Base URL" value={config()?.base_url ?? '—'} />
        <ReadOnlyValue label="Inputs" value={inputs()} />
        <ReadOnlyValue
          label="Request body"
          value={config()?.request_body ? JSON.stringify(config()?.request_body, null, 2) : '—'}
        />
        <ReadOnlyValue
          label="Used by"
          value={(modelName() ? usedBy('model', modelName() as string) : []).join(', ') || 'No agents'}
        />
      </div>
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
            disabled={saving() || busy()}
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
        class="btn btn-ghost btn-sm rounded-none ml-auto text-primary"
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
        {body()}
        <ConfirmDeleteDialog
          open={references() !== null}
          type="model"
          name={modelName() ?? ''}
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
export function ModelForm(props: ModelFormProps) {
  const form = createModelForm(props);
  return (
    <EditorPanel
      type="model"
      title={props.name ?? 'New model'}
      mode={form.mode()}
      footer={form.footer()}
      error={form.error()}
    >
      {form.body()}
    </EditorPanel>
  );
}