import { For, Show, createEffect, createSignal, untrack, type JSX } from 'solid-js';
import { EditorPanel, ReadOnlyValue, type EditorMode } from '../editor/EditorPanel';
import { ConfirmDeleteDialog } from '../editor/ConfirmDeleteDialog';
import { PlusIcon, RemoveIcon } from '../ui/icons/resource-icons';
import {
  mcps,
  runningMcps,
  mcpResources,
  loadMcps,
  loadRunningMcps,
  loadMcpResources,
  createMcp,
  updateMcp,
  deleteMcp,
  startMcp,
  stopMcp,
  authorizeMcp,
  loadUsage,
  usedBy,
  type McpConfig,
  type RemoteMcpConfig,
  type McpServerResources,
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
const LABEL = 'mb-1 block text-[10px] font-bold uppercase tracking-[0.16em] text-base-content/65';

/** One editable row of a string map: an `env` or a `headers` entry. */
type DraftPair = { key: string; value: string };

/**
 * The three transports the form edits. `stdio` is the absence of a remote
 * endpoint; a bare `url` on disk reads as `sse`, which is the gateway default.
 */
type Transport = 'stdio' | 'sse' | 'http';

const TRANSPORTS: { label: string; value: Transport }[] = [
  { label: 'Stdio', value: 'stdio' },
  { label: 'SSE', value: 'sse' },
  { label: 'HTTP', value: 'http' },
];

/** The view-mode wording for one transport, as the config file spells it. */
const TRANSPORT_VIEW_LABEL: Record<Transport, string> = {
  stdio: 'Stdio',
  sse: 'SSE (HTTP+SSE)',
  http: 'HTTP (Streamable)',
};

/** `command` means stdio, a `url` the remote member, and a bare `url` is `sse`. */
const isRemote = (config: McpConfig | null): config is RemoteMcpConfig =>
  config !== null && 'url' in config;

const transportOf = (config: McpConfig | null): Transport => {
  if (!config) return 'stdio';
  if (!isRemote(config)) return 'stdio';
  return config.type === 'http' ? 'http' : 'sse';
};

/** A draft map row back to a plain string record: trimmed keys, empty keys dropped. */
const toRecord = (pairs: DraftPair[]): Record<string, string> => {
  const record: Record<string, string> = {};
  for (const pair of pairs) {
    const key = pair.key.trim();
    if (key === '') continue;
    record[key] = pair.value;
  }
  return record;
};

const toPairs = (record: Record<string, string> | undefined): DraftPair[] =>
  Object.entries(record ?? {}).map(([key, value]) => ({ key, value: String(value) }));

/**
 * The MCP form logic shared by the page column and the dialog, so both
 * surfaces are the same form. The caller decides the frame.
 *
 * One form edits both config families: the transport selector switches between
 * the stdio member (`command`/`args`/`env`) and the remote member
 * (`url`/`headers`, typed `sse` or `http`).
 */
export function createMcpForm(props: McpFormProps): McpFormState {
  const [mode, setMode] = createSignal<EditorMode>(
    props.initialMode ?? (props.name ? 'view' : 'create'),
  );
  const [mcpName, setMcpName] = createSignal<string | null>(props.name ?? null);
  const [nameDraft, setNameDraft] = createSignal('');
  const [transport, setTransport] = createSignal<Transport>('stdio');
  const [commandDraft, setCommandDraft] = createSignal('');
  const [args, setArgs] = createSignal<string[]>([]);
  const [env, setEnv] = createSignal<DraftPair[]>([]);
  const [urlDraft, setUrlDraft] = createSignal('');
  const [headers, setHeaders] = createSignal<DraftPair[]>([]);
  const [reveal, setReveal] = createSignal(false);
  const [message, setMessage] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const [references, setReferences] = createSignal<string[] | null>(null);
  /** The last start attempt answered `needsAuth`: the Authorize button is offered. */
  const [needsAuth, setNeedsAuth] = createSignal(false);
  /** The one line of guidance beside the Authorize button; never an error. */
  const [authHint, setAuthHint] = createSignal('');
  /** The surfaces of the open server, once loaded; never a previous server's. */
  const [serverResources, setServerResources] = createSignal<McpServerResources | null>(null);
  /** The server whose surfaces were already asked for; cleared on entry switch. */
  let resourcesLoadedFor: string | null = null;

  const config = (): McpConfig | null => {
    const name = mcpName();
    if (!name) return null;
    return mcps()[name] ?? null;
  };

  const remoteConfig = (): RemoteMcpConfig | null => {
    const cfg = config();
    return isRemote(cfg) ? cfg : null;
  };

  const stdioConfig = () => {
    const cfg = config();
    return cfg !== null && !isRemote(cfg) ? cfg : undefined;
  };

  const running = () => {
    const name = mcpName();
    return name ? runningMcps()[name] : undefined;
  };

  /**
   * The Status line. `authed` is the gateway's answer to "is an OAuth token
   * stored for this server?", and it is false for a server that has no OAuth at
   * all — every stdio one included — so only a remote entry can read as "not
   * authorized"; a stdio one keeps the wording it always had.
   */
  const statusText = () => {
    const entry = running();
    if (!entry) return 'Stopped';
    return entry.kind !== 'stdio' && entry.authed === false
      ? 'Running · not authorized'
      : 'Running';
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
      // The authorization state belongs to the server that was open, so it is
      // reset with everything else: no Authorize button and no leftover hint
      // may survive into the next entry.
      setNeedsAuth(false);
      setAuthHint('');
      // Every draft is reset here, not only the ones for the family being
      // opened: a value left over from the previously opened server must never
      // survive into this one, whichever transport it turns out to use.
      setNameDraft(name ?? '');
      setCommandDraft('');
      setArgs([]);
      setEnv([]);
      setUrlDraft('');
      setHeaders([]);
      // The surfaces belong to the server that was open: a URI, a template or
      // a prompt from one server must never show under another name.
      setServerResources(null);
      resourcesLoadedFor = null;
      if (name) {
        const cfg = mcps()[name] ?? null;
        setTransport(transportOf(cfg));
        if (isRemote(cfg)) {
          setUrlDraft(cfg.url);
          setHeaders(toPairs(cfg.headers));
        } else {
          setCommandDraft(cfg?.command ?? '');
          setArgs([...(cfg?.args ?? [])]);
          setEnv(toPairs(cfg?.env));
        }
        setMode(props.initialMode ?? 'view');
      } else {
        // A new entry starts on stdio: today's flow, unchanged.
        setTransport('stdio');
        setMode(props.initialMode ?? 'create');
      }
    });
  });

  /**
   * The surfaces of the open server are fetched ONCE, and only when there is
   * something to fetch: the server is running, the form is in view mode on a
   * surface that owns the runtime block, and the gateway counted at least one
   * resource, template or prompt. A stopped server fires nothing, and a
   * keystroke in edit mode fires nothing either — `resourcesLoadedFor` is
   * cleared by the entry-switch effect above when another entry is opened.
   */
  createEffect(() => {
    const name = mcpName();
    const entry = running();
    if (!name || !entry) {
      // Nothing running to inspect; a later start asks again.
      resourcesLoadedFor = null;
      setServerResources(null);
      return;
    }
    if (mode() !== 'view' || props.showRuntime !== true) return;
    const { resources, resourceTemplates, prompts } = entry.counts;
    if (resources + resourceTemplates + prompts === 0) return;
    if (resourcesLoadedFor === name) return;
    resourcesLoadedFor = name;
    void loadMcpResources(name).then(() => {
      untrack(() => {
        // An answer for a server the form has already left never lands.
        if (mcpName() !== name) return;
        setServerResources(mcpResources()[name] ?? null);
      });
    });
  });

  const patchArg = (index: number, value: string) => {
    setArgs((prev) => prev.map((entry, i) => (i === index ? value : entry)));
  };

  const patchEnv = (index: number, part: 'key' | 'value', value: string) => {
    setEnv((prev) => prev.map((entry, i) => (i === index ? { ...entry, [part]: value } : entry)));
  };

  const patchHeader = (index: number, part: 'key' | 'value', value: string) => {
    setHeaders((prev) => prev.map((entry, i) => (i === index ? { ...entry, [part]: value } : entry)));
  };

  /**
   * The config the form would save. The stdio member omits `type` exactly as
   * before; the remote member writes `type` explicitly so the file is
   * unambiguous whichever of the two remote transports is selected. The url
   * goes out trimmed and otherwise untouched: a bad scheme is the gateway's to
   * reject with a readable message, never the form's to rewrite.
   */
  const toConfig = (): McpConfig => {
    if (transport() === 'stdio') {
      return {
        command: commandDraft().trim(),
        args: args().filter((arg) => arg !== ''),
        env: toRecord(env()),
      };
    }
    return {
      type: transport() === 'http' ? 'http' : 'sse',
      url: urlDraft().trim(),
      headers: toRecord(headers()),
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
    if ('command' in next) {
      if (next.command === '') {
        setMessage('command is required');
        return;
      }
    } else {
      if (next.url === '') {
        setMessage('url is required');
        return;
      }
      if (!next.url.startsWith('http://') && !next.url.startsWith('https://')) {
        setMessage('url must start with http:// or https://');
        return;
      }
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
    // A new attempt clears the previous authorization state: the Authorize
    // button only comes back if this very start is refused again.
    setNeedsAuth(false);
    setAuthHint('');
    const result = running() ? await stopMcp(name) : await startMcp(name);
    setBusy(false);
    if (!result.ok) {
      setMessage(result.error);
      // A refused start can be an authorization problem rather than a plain
      // failure; the gateway flags it with `needsAuth`, and the runtime area
      // then offers the Authorize button.
      if (result.needsAuth === true) setNeedsAuth(true);
    }
  };

  /**
   * Begin (or finish) the OAuth flow of the open server.
   *
   * The gateway either answers `{ authorizeUrl }` — the browser has to be sent
   * there, so the URL is opened in a new tab and the user comes back to press
   * Start (the callback page the gateway serves closes itself) — or
   * `{ authorized: true }`, meaning it finished the flow on its own, in which
   * case the start is simply re-run.
   */
  const authorize = async () => {
    const name = mcpName();
    if (!name || busy()) return;
    setBusy(true);
    setMessage('');
    const result = await authorizeMcp(name);
    setBusy(false);
    if (!result.ok) {
      setMessage(result.error);
      return;
    }
    const authorizeUrl = result.authorizeUrl;
    if (authorizeUrl === undefined) {
      // `{ authorized: true }`: nothing to visit, the start can run again.
      setNeedsAuth(false);
      setAuthHint('');
      await toggleRunning();
      return;
    }
    window.open(authorizeUrl, '_blank', 'noopener');
    setAuthHint('Authorize in the opened tab, then press Start.');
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

  /** The transport selector: the flat pressed-button group the app already uses. */
  const transportPicker = () => (
    <div>
      <span class={LABEL}>Transport</span>
      <div class="flex flex-wrap gap-1" role="group" aria-label="Transport">
        <For each={TRANSPORTS}>
          {(entry) => {
            const selected = () => transport() === entry.value;
            return (
              <button
                type="button"
                aria-pressed={selected()}
                onClick={() => setTransport(entry.value)}
                class={`px-2 py-1 border text-[10px] font-bold uppercase tracking-widest font-mono transition-colors ${
                  selected()
                    ? 'border-primary bg-primary/10 text-primary'
                    : 'border-base-content/20 text-base-content/70 hover:border-base-content/40 hover:text-base-content/80'
                }`}
              >
                {entry.label}
              </button>
            );
          }}
        </For>
      </div>
    </div>
  );

  /** The remote fields: URL plus the headers editor, cloned from Environment. */
  const remoteFields = () => (
    <>
      <div>
        <span class={LABEL}>URL</span>
        <input
          class={INPUT}
          aria-label="URL"
          spellcheck={false}
          placeholder="https://host/mcp"
          value={urlDraft()}
          onInput={(e) => setUrlDraft(e.currentTarget.value)}
        />
      </div>

      <div>
        <span class={LABEL}>Headers</span>
        <div class="space-y-1">
          <For each={headers()}>
            {(pair, index) => (
              <div class="flex items-center gap-1">
                <input
                  class={`${INPUT} max-w-[45%]`}
                  aria-label={`Header ${index() + 1} name`}
                  spellcheck={false}
                  placeholder="Authorization"
                  value={pair.key}
                  onInput={(e) => patchHeader(index(), 'key', e.currentTarget.value)}
                />
                <input
                  class={INPUT}
                  aria-label={`Header ${index() + 1} value`}
                  spellcheck={false}
                  placeholder="Bearer ${API_TOKEN}"
                  value={pair.value}
                  onInput={(e) => patchHeader(index(), 'value', e.currentTarget.value)}
                />
                <button
                  type="button"
                  class="btn btn-ghost btn-xs rounded-none px-1.5 text-base-content/70 hover:text-error"
                  aria-label={`Remove header ${index() + 1}`}
                  onClick={() => setHeaders((prev) => prev.filter((_, i) => i !== index()))}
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
          onClick={() => setHeaders((prev) => [...prev, { key: '', value: '' }])}
        >
          <PlusIcon class="size-3.5" aria-hidden="true" />
          Add header
        </button>
        <div class="mt-1 font-mono text-[10px] text-base-content/65">
          Use {'${SECRET_NAME}'} to read a value from Settings → Secrets
        </div>
      </div>
    </>
  );

  /** The stdio fields: identical to the form before remote servers existed. */
  const stdioFields = () => (
    <>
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
                  class="btn btn-ghost btn-xs rounded-none px-1.5 text-base-content/70 hover:text-error"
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
                  class="btn btn-ghost btn-xs rounded-none px-1.5 text-base-content/70 hover:text-error"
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
    </>
  );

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
          <div class="mt-1 font-mono text-[10px] text-base-content/65">name cannot be changed</div>
        </Show>
      </div>

      {transportPicker()}

      <Show when={transport() === 'stdio'} fallback={remoteFields()}>
        {stdioFields()}
      </Show>
    </div>
  );

  /**
   * A stored string map, masked until the Show values toggle is flipped. The
   * value on disk for a `${SECRET_NAME}` header is the placeholder itself, so
   * "reveal" reveals the placeholder: no secret ever reaches the browser.
   */
  const shownMap = (label: string, record: Record<string, string>) => (
    <div>
      <div class="mb-1 flex items-center gap-2">
        <span class={`${LABEL} mb-0`}>{label}</span>
        <Show when={Object.keys(record).length > 0}>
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
        when={Object.keys(record).length > 0}
        fallback={<div class="text-[13px] text-base-content/65">—</div>}
      >
        <div class="space-y-0.5 font-mono text-[13px]">
          <For each={Object.entries(record)}>
            {([key, value]) => (
              <div class="break-all">
                {key} = {reveal() ? value : MASK}
              </div>
            )}
          </For>
        </div>
      </Show>
    </div>
  );

  /**
   * The non-tool surfaces of the running server: resources, resource templates
   * and prompts, read-only. Each list is rendered only when it has something in
   * it, so a server that advertises none of the three adds nothing at all.
   * Nothing here is masked: a URI, a template pattern and an argument name are
   * not secrets.
   */
  const surfaces = () => {
    const found = serverResources();
    if (!found) return null;
    return (
      <>
        <Show when={found.resources.length > 0}>
          <div>
            <span class={LABEL}>Resources</span>
            <div class="space-y-0.5 font-mono text-[13px]">
              <For each={found.resources}>
                {(resource) => (
                  <div class="break-all">
                    {resource.name || '—'}{' '}
                    <span class="text-base-content/65">{resource.uri}</span>
                  </div>
                )}
              </For>
            </div>
          </div>
        </Show>
        <Show when={found.resourceTemplates.length > 0}>
          <div>
            <span class={LABEL}>Resource templates</span>
            <div class="space-y-0.5 font-mono text-[13px]">
              <For each={found.resourceTemplates}>
                {(template) => (
                  <div class="break-all">
                    {template.name || '—'}{' '}
                    <span class="text-base-content/65">{template.uriTemplate}</span>
                  </div>
                )}
              </For>
            </div>
          </div>
        </Show>
        <Show when={found.prompts.length > 0}>
          <div>
            <span class={LABEL}>Prompts</span>
            <div class="space-y-0.5 font-mono text-[13px]">
              <For each={found.prompts}>
                {(prompt) => (
                  <div class="break-all">
                    {prompt.name || '—'}{' '}
                    <span class="text-base-content/65">
                      {(prompt.arguments ?? []).map((arg) => arg.name).join(', ') || '—'}
                    </span>
                  </div>
                )}
              </For>
            </div>
          </div>
        </Show>
      </>
    );
  };

  const viewBody = () => (
    <div class="space-y-4">
      <ReadOnlyValue label="Name" value={mcpName() ?? ''} />
      <ReadOnlyValue label="Type" value={TRANSPORT_VIEW_LABEL[transportOf(config())]} />
      <Show
        when={isRemote(config())}
        fallback={
          <>
            <ReadOnlyValue label="Command" value={stdioConfig()?.command ?? ''} />
            <div>
              <span class={LABEL}>Arguments</span>
              <Show
                when={(stdioConfig()?.args ?? []).length > 0}
                fallback={<div class="text-[13px] text-base-content/65">—</div>}
              >
                <div class="space-y-0.5 font-mono text-[13px]">
                  <For each={stdioConfig()?.args ?? []}>
                    {(arg) => <div class="break-all">{arg}</div>}
                  </For>
                </div>
              </Show>
            </div>
            {shownMap('Environment', stdioConfig()?.env ?? {})}
          </>
        }
      >
        <ReadOnlyValue label="URL" value={remoteConfig()?.url ?? ''} />
        {shownMap('Headers', remoteConfig()?.headers ?? {})}
      </Show>
      <Show when={props.showRuntime}>
        <div>
          <div class="mb-1 flex items-center gap-2">
            <span class={`${LABEL} mb-0`}>Status</span>
            <Show when={running()?.kind}>
              <span class="font-mono text-[10px] font-bold uppercase tracking-[0.14em] text-base-content/65">
                {running()?.kind}
              </span>
            </Show>
          </div>
          <div class="text-[13px] leading-relaxed whitespace-pre-wrap break-words">
            {statusText()}
          </div>
          <Show when={needsAuth()}>
            <div class="mt-2 flex flex-wrap items-center gap-2">
              <button
                type="button"
                class="btn btn-ghost btn-xs rounded-none text-accent hover:bg-accent/10"
                disabled={busy()}
                onClick={authorize}
              >
                Authorize
              </button>
              <Show when={authHint()}>
                <span class="font-mono text-[10px] text-base-content/65">{authHint()}</span>
              </Show>
            </div>
          </Show>
        </div>
        <Show when={running()}>
          <div>
            <span class={LABEL}>Tools</span>
            <Show
              when={(running()?.tools ?? []).length > 0}
              fallback={<div class="text-[13px] text-base-content/65">—</div>}
            >
              <div class="space-y-0.5 font-mono text-[13px]">
                <For each={running()?.tools ?? []}>{(tool) => <div class="break-all">{tool}</div>}</For>
              </div>
            </Show>
          </div>
          {surfaces()}
        </Show>
      </Show>
      <ReadOnlyValue
        label="Used by"
        value={(mcpName() ? usedBy('mcp', mcpName() as string) : []).join(', ') || 'No agents'}
      />
    </div>
  );

  const body = () => <Show when={mode() === 'view'} fallback={fields()}>{viewBody()}</Show>;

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
