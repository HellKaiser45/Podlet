import { For, Show, createEffect, createSignal, onMount, untrack } from 'solid-js';
import { ResourcePage } from '../components/editor/ResourcePage';
import { EditorPanel, ReadOnlyValue, type EditorMode } from '../components/editor/EditorPanel';
import { ConfirmDeleteDialog } from '../components/editor/ConfirmDeleteDialog';
import { PlusIcon, RemoveIcon, TypeIcon } from '../components/ui/icons/resource-icons';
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
  usageOf,
  type McpConfig,
} from '../stores/resources.store';
import { loadAgents } from '../stores/agent-builder.store';

const NEW_KEY = '__new__';
const MASK = '••••••••';
const INPUT =
  'input input-sm h-8 w-full rounded-[2px] bg-base-200 border border-base-content/10 font-mono text-[13px] focus:border-accent focus:outline-none';
const LABEL = 'mb-1 block text-[10px] font-bold uppercase tracking-[0.16em] text-base-content/40';

type EnvPair = { key: string; value: string };

export default function McpsPage() {
  const [creating, setCreating] = createSignal(false);
  const [selected, setSelected] = createSignal<string | null>(null);
  const [mode, setMode] = createSignal<EditorMode>('view');
  const [nameDraft, setNameDraft] = createSignal('');
  const [commandDraft, setCommandDraft] = createSignal('');
  const [args, setArgs] = createSignal<string[]>([]);
  const [env, setEnv] = createSignal<EnvPair[]>([]);
  const [reveal, setReveal] = createSignal(false);
  const [message, setMessage] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const [references, setReferences] = createSignal<string[] | null>(null);

  onMount(() => {
    void loadMcps();
    void loadRunningMcps();
    void loadAgents();
  });

  const shown = () => creating() || selected() !== null;
  const columnKey = () => (creating() ? NEW_KEY : selected());

  const config = (): McpConfig | null => {
    const name = selected();
    if (!name) return null;
    return mcps()[name] ?? null;
  };

  const running = () => {
    const name = selected();
    return name ? runningMcps()[name] : undefined;
  };

  createEffect(() => {
    const name = selected();
    const isNew = creating();
    untrack(() => {
      setMessage('');
      setReferences(null);
      setBusy(false);
      setReveal(false);
      if (isNew) {
        setNameDraft('');
        setCommandDraft('');
        setArgs([]);
        setEnv([]);
        setMode('create');
        return;
      }
      if (name) {
        const cfg = mcps()[name];
        setNameDraft(name);
        setCommandDraft(cfg?.command ?? '');
        setArgs([...(cfg?.args ?? [])]);
        setEnv(
          Object.entries(cfg?.env ?? {}).map(([key, value]) => ({ key, value: String(value) })),
        );
        setMode('view');
      }
    });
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

  const patchArg = (index: number, value: string) => {
    setArgs((prev) => prev.map((entry, i) => (i === index ? value : entry)));
  };

  const patchEnv = (index: number, part: 'key' | 'value', value: string) => {
    setEnv((prev) =>
      prev.map((entry, i) => (i === index ? { ...entry, [part]: value } : entry)),
    );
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
    const name = editing ? (selected() ?? '') : nameDraft().trim();
    if (name === '') {
      setMessage('name is required');
      return;
    }
    const config = toConfig();
    if (config.command === '') {
      setMessage('command is required');
      return;
    }
    setBusy(true);
    setMessage('');
    const result = editing ? await updateMcp(name, config) : await createMcp(name, config);
    setBusy(false);
    if (!result.ok) {
      setMessage(result.error);
      return;
    }
    await loadMcps();
    if (editing) {
      setMode('view');
      return;
    }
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
    setMode('view');
  };

  const toggleRunning = async () => {
    const name = selected();
    if (!name || busy()) return;
    setBusy(true);
    setMessage('');
    const result = running() ? await stopMcp(name) : await startMcp(name);
    setBusy(false);
    if (!result.ok) setMessage(result.error);
  };

  const remove = async () => {
    const name = selected();
    if (!name || busy()) return;
    setBusy(true);
    setMessage('');
    const result = await deleteMcp(name);
    setBusy(false);
    if (result.ok) {
      setSelected(null);
      await loadMcps();
      await loadRunningMcps();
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
    const result = await deleteMcp(name, true);
    setBusy(false);
    setReferences(null);
    if (!result.ok) {
      setMessage(result.error);
      return;
    }
    setSelected(null);
    await loadMcps();
    await loadRunningMcps();
  };

  const body = () => (
    <Show
      when={mode() === 'view'}
      fallback={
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
              <div class="mt-1 font-mono text-[10px] text-base-content/40">
                name cannot be changed
              </div>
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
      }
    >
      <div class="space-y-4">
        <ReadOnlyValue label="Name" value={selected() ?? ''} />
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
        <ReadOnlyValue
          label="Used by"
          value={
            (selected() ? usageOf('mcp', selected() as string) : []).join(', ') || 'No agents'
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
        class="btn btn-ghost btn-sm rounded-none text-accent hover:bg-accent/10"
        disabled={busy()}
        onClick={toggleRunning}
      >
        {running() ? 'Stop' : 'Start'}
      </button>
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

  return (
    <div class="flex h-full min-h-0 p-3">
      <ResourcePage
        type="mcp"
        title="MCPs"
        items={Object.entries(mcps()).map(([name, cfg]) => ({
          name,
          status: runningMcps()[name] ? 'Running' : cfg.command,
        }))}
        selected={columnKey()}
        onSelect={select}
        onNew={startNew}
        usageCount={(name) => usageOf('mcp', name).length}
      >
        <Show
          when={shown()}
          fallback={
            <div class="flex flex-1 flex-col items-center justify-center gap-3">
              <TypeIcon type="mcp" class="size-6 text-accent" />
              <div class="text-[10px] font-bold uppercase tracking-[0.14em] text-base-content/40">
                MCPs
              </div>
              <button
                type="button"
                class="btn btn-ghost btn-xs gap-1.5 rounded-none border border-dashed border-accent/40 text-accent"
                onClick={startNew}
              >
                <PlusIcon class="size-3.5" aria-hidden="true" />
                New MCP
              </button>
            </div>
          }
        >
          <EditorPanel
            type="mcp"
            title={creating() ? 'New MCP' : (selected() ?? '')}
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
        type="mcp"
        name={selected() ?? ''}
        referencedBy={references() ?? []}
        busy={busy()}
        onCancel={() => setReferences(null)}
        onConfirm={removeWithCascade}
      />
    </div>
  );
}