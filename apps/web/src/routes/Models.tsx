import { Show, createEffect, createSignal, onMount, untrack } from 'solid-js';
import { keyNameForProvider } from '@podlet/types';
import { ResourcePage } from '../components/editor/ResourcePage';
import { EditorPanel, ReadOnlyValue, type EditorMode } from '../components/editor/EditorPanel';
import { ConfirmDeleteDialog } from '../components/editor/ConfirmDeleteDialog';
import { PlusIcon, TypeIcon } from '../components/ui/icons/resource-icons';
import ModelFields, {
  type Draft,
  emptyDraft,
  fromConfig,
  parseRequestBody,
} from '../components/models/ModelFields';
import {
  models,
  selectedModelName,
  selectModel,
  loadModels,
  createModel,
  updateModel,
  deleteModel,
  fetchSecretStatus,
  type ModelPatch,
} from '../stores/models.store';
import { loadAgents } from '../stores/agent-builder.store';
import type { ModelConfig } from '../stores/agent-builder.store';
import { usageOf } from '../stores/resources.store';

const NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const KEY_RE = /^[A-Z][A-Z0-9_]{0,63}$/;

/** Placeholder for the mobile column switch while a new model is being written. */
const NEW_KEY = '__new__';

export default function ModelsPage() {
  const [creating, setCreating] = createSignal(false);
  const [mode, setMode] = createSignal<EditorMode>('view');
  const [nameDraft, setNameDraft] = createSignal('');
  const [draft, setDraft] = createSignal<Draft>(emptyDraft());
  const [hadCapabilities, setHadCapabilities] = createSignal(false);
  const [message, setMessage] = createSignal('');
  const [nameError, setNameError] = createSignal(false);
  const [saving, setSaving] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [keyStatus, setKeyStatus] = createSignal<Record<string, boolean>>({});
  const [references, setReferences] = createSignal<string[] | null>(null);

  onMount(() => {
    void loadModels();
    void loadAgents();
  });

  const selected = () => selectedModelName();
  const shown = () => creating() || selected() !== null;
  const columnKey = () => (creating() ? NEW_KEY : selected());

  const config = (): ModelConfig | undefined => {
    const name = selected();
    return name ? models()[name] : undefined;
  };

  const patch = (p: Partial<Draft>) => setDraft({ ...draft(), ...p });

  const refreshKeyStatus = async () => {
    setKeyStatus(await fetchSecretStatus());
  };

  createEffect(() => {
    const name = selected();
    const isNew = creating();
    untrack(() => {
      setMessage('');
      setNameError(false);
      setReferences(null);
      setSaving(false);
      if (isNew) {
        setNameDraft('');
        setHadCapabilities(false);
        setDraft(emptyDraft());
        setMode('create');
        return;
      }
      if (name) {
        const cfg = models()[name];
        setNameDraft(name);
        setHadCapabilities(!!cfg?.capabilities);
        setDraft(fromConfig(cfg));
        setMode('view');
      }
    });
    void refreshKeyStatus();
  });

  const select = (name: string | null) => {
    setCreating(false);
    selectModel(name);
  };

  const startNew = () => {
    selectModel(null);
    setReferences(null);
    setCreating(true);
  };

  const save = async () => {
    if (saving()) return;
    const wasEdit = mode() === 'edit';
    const name = wasEdit ? (selected() ?? '') : nameDraft().trim();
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
      : await createModel(name, body as ModelConfig);
    setSaving(false);
    void refreshKeyStatus();
    if (!result.ok) {
      setMessage(result.error);
      return;
    }
    await loadModels();
    if (wasEdit) {
      setMode('view');
    } else {
      setCreating(false);
      selectModel(name);
    }
  };

  const cancel = () => {
    setMessage('');
    if (mode() === 'create') {
      setCreating(false);
      selectModel(null);
      return;
    }
    setMode('view');
  };

  const remove = async () => {
    const name = selected();
    if (!name || busy()) return;
    setBusy(true);
    setMessage('');
    const result = await deleteModel(name);
    setBusy(false);
    if (result.ok) {
      selectModel(null);
      await loadModels();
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
    const result = await deleteModel(name, true);
    setBusy(false);
    setReferences(null);
    if (!result.ok) {
      setMessage(result.error);
      return;
    }
    selectModel(null);
    await loadModels();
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
        />
      }
    >
      <div class="space-y-4">
        <ReadOnlyValue label="Name" value={selected() ?? ''} />
        <ReadOnlyValue label="Provider" value={config()?.provider ?? ''} />
        <ReadOnlyValue label="Model" value={config()?.model ?? ''} />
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
          value={
            (selected() ? usageOf('model', selected() as string) : []).join(', ') || 'No agents'
          }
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

  return (
    <div class="flex h-full min-h-0 p-3">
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
          <EditorPanel
            type="model"
            title={creating() ? 'New model' : (selected() ?? '')}
            mode={mode()}
            footer={footer()}
            error={message()}
          >
            {body()}
          </EditorPanel>
        </Show>
      </ResourcePage>

      <ConfirmDeleteDialog
        open={references() !== null}
        type="model"
        name={selected() ?? ''}
        referencedBy={references() ?? []}
        busy={busy()}
        onCancel={() => setReferences(null)}
        onConfirm={removeWithCascade}
      />
    </div>
  );
}