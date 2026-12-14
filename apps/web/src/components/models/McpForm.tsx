import { For, Show, createEffect, createSignal, untrack, type JSX } from 'solid-js';
import { EditorPanel, ReadOnlyValue, type EditorMode } from '../editor/EditorPanel';
import { ConfirmDeleteDialog } from '../editor/ConfirmDeleteDialog';
import { PlusIcon, RemoveIcon } from '../ui/icons/resource-icons';
import {
  mcps,
  runningMcps,
  loadMcps,
  loadRunningMcps,
  createMcp,
  updateMcp,
  deleteMcp,
  startMcp,
  stopMcp,
  loadUsage,
  usedBy,
  type McpConfig,
} from '../../stores/resources.store';

export interface McpFormProps {
  name: string | null;
  /**
   * Open flag for surfaces that stay mounted (the dialog). Pass a getter when
   * it must be tracked. The form resets its state each time this is true.
   */
  open?: boolean | (() => boolean);
  initialMode?: EditorMode;
  /** The page column also owns the server runtime (Start/Stop, Status, Tools). */
  showRuntime?: boolean;
  onSaved?: (name: string) => void;
  onDeleted?: (name: string) => void;
  onCancelled?: () => void;
}

export interface McpFormState {
  mode: () => EditorMode;
  error: () => string;
  body: () => JSX.Element;
  footer: () => JSX.Element;
}

const MASK = '••••••••';
const INPUT =
  'input input-sm h-8 w-full rounded-[2px] bg-base-200 border border-base-content/10 font-mono text-[13px] focus:border-accent focus:outline-none';
const LABEL = 'mb-1 block text-[10px] font-bold uppercase tracking-[0.16em] text-base-content/40';

type EnvPair = { key: string; value: string };

/**
 * The MCP form logic shared by the page column and the dialog, so both
 * surfaces are the same form. The caller decides the frame.
 */
export function createMcpForm(props: McpFormProps): McpFormState {
  const [mode, setMode] = createSignal<EditorMode>(
    props.initialMode ?? (props.name ? 'view' : 'create'),
  );
  const [mcpName, setMcpName] = createSignal<string | null>(props.name ?? null);
  const [nameDraft, setNameDraft] = createSignal('');
  const [commandDraft, setCommandDraft] = createSignal('');
  const [args, setArgs] = createSignal<string[]>([]);
  const [env, setEnv] = createSignal<EnvPair[]>([]);
  const [reveal, setReveal] = createSignal(false);
  const [message, setMessage] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const [references, setReferences] = createSignal<string[] | null>(null);

  const config = (): McpConfig | null => {
    const name = mcpName();
    if (!name) return null;
    return mcps()[name] ?? null;
  };

  const running = () => {
    const name = mcpName();
    return name ? runningMcps()[name] : undefined;
  };

  createEffect(() => {
    const openProp = props.open;
    const open = typeof openProp === 'function' ? openProp() : (openProp ?? true);
    const name = props.name ?? null;
    if (!open) return;
    untrack(() => {
      setMcpName(name);
      setMessage('');
      if (name) void loadUsage('mcp', [name]);
      setReferences(null);
      setBusy(false);
      setReveal(false);
      if (name) {
        const cfg = mcps()[name];
        setNameDraft(name);
        setCommandDraft(cfg?.command ?? '');
        setArgs([...(cfg?.args ?? [])]);
        setEnv(Object.entries(cfg?.env ?? {}).map(([key, value]) => ({ key, value: String(value) })));
        setMode(props.initialMode ?? 'view');
      } else {
        setNameDraft('');
        setCommandDraft('');
        setArgs([]);
        setEnv([]);
        setMode(props.initialMode ?? 'create');
      }
    });
  });

  const patchArg = (index: number, value: string) => {
    setArgs((prev) => prev.map((entry, i) => (i === index ? value : entry)));
  };

  const patchEnv = (index: number, part: 'key' | 'value', value: string) => {
    setEnv((prev) => prev.map((entry, i) => (i === index ? { ...entry, [part]: value } : entry)));
  };

  const toConfig = (): McpConfig => {
    const record: Record<string, string> = {};
    for (const pair of env()) {
      const key = pair.key.trim();
      if (key === '') continue;
      record[key] = pair.value;
    }
    return {
      command: commandDraft().trim(),
      args: args().filter((arg) => arg !== ''),
      env: record,
    };
  };

  const save = async () => {
    if (busy()) return;
    const editing = mode() === 'edit';
    const name = editing ? (mcpName() ?? '') : nameDraft().trim();
    if (name === '') {
      setMessage('name is required');
      return;
    }
    const next = toConfig();
    if (next.command === '') {
      setMessage('command is required');
      return;
    }
    setBusy(true);
    setMessage('');
    const result = editing ? await updateMcp(name, next) : await createMcp(name, next);
    setBusy(false);
    if (!result.ok) {
      setMessage(result.error);
      return;
    }
    await loadMcps();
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

  const toggleRunning = async () => {
    const name = mcpName();
    if (!name || busy()) return;
    setBusy(true);
    setMessage('');
    const result = running() ? await stopMcp(name) : await startMcp(name);
    setBusy(false);
    if (!result.ok) setMessage(result.error);
  };

  const remove = async () => {
    const name = mcpName();
    if (!name || busy()) return;
    setBusy(true);
    setMessage('');
    const result = await deleteMcp(name);
    setBusy(false);
    if (result.ok) {
      await loadMcps();
      await loadRunningMcps();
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
    const name = mcpName();
    if (!name || busy()) return;
    setBusy(true);
    setMessage('');
    const result = await deleteMcp(name, true);
    setBusy(false);
    setReferences(null);
    if (!result.ok) {
      setMessage(result.error);
      return;
    }
    await loadMcps();
    await loadRunningMcps();
    props.onDeleted?.(name);
  };

  const fields = () => (
    <div class="space-y-4">
      <div>
        <span class={LABEL}>Name</span>
        <input
          class={INPUT}
          aria-label="MCP name"
          spellcheck={false}
          disabled={mode() === 'edit'}
          value={nameDraft()}
          onInput={(e) => setNameDraft(e.currentTarget.value)}
        />
        <Show when={mode() === 'edit'}>
          <div class="mt-1 font-mono text-[10px] text-base-content/40">name cannot be changed</div>
        </Show>
      </div>

      <div>
        <span class={LABEL}>Command</span>
        <input
          class={INPUT}
          aria-label="Command"
          spellcheck={false}
          placeholder="npx"
          value={commandDraft()}
          onInput={(e) => setCommandDraft(e.currentTarget.value)}
        />
      </div>

      <div>
        <span class={LABEL}>Arguments</span>
        <div class="space-y-1">
          <For each={args()}>
            {(arg, index) => (
              <div class="flex items-center gap-1">
                <input
                  class={INPUT}
                  aria-label={`Argument ${index() + 1}`}
                  spellcheck={false}
                  value={arg}
                  onInput={(e) => patchArg(index(), e.currentTarget.value)}
                />
                <button
                  type="button"
                  class="btn btn-ghost btn-xs rounded-none px-1.5 text-base-content/50 hover:text-error"
                  aria-label={`Remove argument ${index() + 1}`}
                  onClick={() => setArgs((prev) => prev.filter((_, i) => i !== index()))}
                >
                  <RemoveIcon class="size-3.5" aria-hidden="true" />
                </button>
              </div>
            )}
          </For>
        </div>
        <button
          type="button"
          class="btn btn-ghost btn-xs mt-1 gap-1.5 rounded-none text-accent"
          onClick={() => setArgs((prev) => [...prev, ''])}
        >
          <PlusIcon class="size-3.5" aria-hidden="true" />
          Add argument
        </button>
      </div>

      <div>
        <span class={LABEL}>Environment</span>
        <div class="space-y-1">
          <For each={env()}>
            {(pair, index) => (
              <div class="flex items-center gap-1">
                <input
                  class={`${INPUT} max-w-[45%]`}
                  aria-label={`Variable ${index() + 1} name`}
                  spellcheck={false}
                  placeholder="API_TOKEN"
                  value={pair.key}
                  onInput={(e) => patchEnv(index(), 'key', e.currentTarget.value)}
                />
                <input
                  class={INPUT}
                  aria-label={`Variable ${index() + 1} value`}
                  spellcheck={false}
                  value={pair.value}
                  onInput={(e) => patchEnv(index(), 'value', e.currentTarget.value)}
                />
                <button
                  type="button"
                  class="btn btn-ghost btn-xs rounded-none px-1.5 text-base-content/50 hover:text-error"
                  aria-label={`Remove variable ${index() + 1}`}
                  onClick={() => setEnv((prev) => prev.filter((_, i) => i !== index()))}
                >
                  <RemoveIcon class="size-3.5" aria-hidden="true" />
                </button>
              </div>
            )}
          </For>
        </div>
        <button
          type="button"
          class="btn btn-ghost btn-xs mt-1 gap-1.5 rounded-none text-accent"
          onClick={() => setEnv((prev) => [...prev, { key: '', value: '' }])}
        >
          <PlusIcon class="size-3.5" aria-hidden="true" />
          Add variable
        </button>
      </div>
    </div>
  );

  const body = () => (
    <Show when={mode() === 'view'} fallback={fields()}>
      <div class="space-y-4">
        <ReadOnlyValue label="Name" value={mcpName() ?? ''} />
        <ReadOnlyValue label="Command" value={config()?.command ?? ''} />
        <div>
          <span class={LABEL}>Arguments</span>
          <Show
            when={(config()?.args ?? []).length > 0}
            fallback={<div class="text-[13px] text-base-content/40">None</div>}
          >
            <div class="space-y-0.5 font-mono text-[13px]">
              <For each={config()?.args ?? []}>{(arg) => <div class="break-all">{arg}</div>}</For>
            </div>
          </Show>
        </div>
        <div>
          <div class="mb-1 flex items-center gap-2">
            <span class={`${LABEL} mb-0`}>Environment</span>
            <Show when={Object.keys(config()?.env ?? {}).length > 0}>
              <button
                type="button"
                class="btn btn-ghost btn-xs rounded-none text-accent"
                onClick={() => setReveal(!reveal())}
              >
                {reveal() ? 'Hide values' : 'Show values'}
              </button>
            </Show>
          </div>
          <Show
            when={Object.keys(config()?.env ?? {}).length > 0}
            fallback={<div class="text-[13px] text-base-content/40">None</div>}
          >
            <div class="space-y-0.5 font-mono text-[13px]">
              <For each={Object.entries(config()?.env ?? {})}>
                {([key, value]) => (
                  <div class="break-all">
                    {key} = {reveal() ? value : MASK}
                  </div>
                )}
              </For>
            </div>
          </Show>
        </div>
        <Show when={props.showRuntime}>
          <ReadOnlyValue label="Status" value={running() ? 'Running' : 'Stopped'} />
          <Show when={running()}>
            <div>
              <span class={LABEL}>Tools</span>
              <Show
                when={(running()?.tools ?? []).length > 0}
                fallback={<div class="text-[13px] text-base-content/40">None reported</div>}
              >
                <div class="space-y-0.5 font-mono text-[13px]">
                  <For each={running()?.tools ?? []}>{(tool) => <div class="break-all">{tool}</div>}</For>
                </div>
              </Show>
            </div>
          </Show>
        </Show>
        <ReadOnlyValue
          label="Used by"
          value={(mcpName() ? usedBy('mcp', mcpName() as string) : []).join(', ') || 'No agents'}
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
            disabled={busy()}
            onClick={save}
          >
            Save
          </button>
        </>
      }
    >
      <Show when={props.showRuntime}>
        <button
          type="button"
          class="btn btn-ghost btn-sm rounded-none text-accent hover:bg-accent/10"
          disabled={busy()}
          onClick={toggleRunning}
        >
          {running() ? 'Stop' : 'Start'}
        </button>
      </Show>
      <button
        type="button"
        class="btn btn-ghost btn-sm rounded-none text-error hover:bg-error/10"
        onClick={remove}
      >
        Delete
      </button>
      <button
        type="button"
        class="btn btn-ghost btn-sm rounded-none ml-auto text-accent"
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
          type="mcp"
          name={mcpName() ?? ''}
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
export function McpForm(props: McpFormProps) {
  const form = createMcpForm(props);
  return (
    <EditorPanel
      type="mcp"
      title={props.name ?? 'New MCP'}
      mode={form.mode()}
      footer={form.footer()}
      error={form.error()}
    >
      {form.body()}
    </EditorPanel>
  );
}