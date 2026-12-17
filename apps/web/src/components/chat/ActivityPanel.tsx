import { createSignal, For, Show } from "solid-js";
import { state, mainInstanceId } from "../../stores/chat.store";
import type { ToolCall, ThinkingEntry } from "../../stores/chat.store";
import type { ChatCompletionMessageParam } from "@podlet/types";
import ArtifactCard from "./artifact-card";
import { messageArtifacts } from "../../types/artifacts";

// ─── Tool Call Row ────────────────────────────────────────────────────────────

function ToolRow(props: { tool: ToolCall }) {
  const [open, setOpen] = createSignal(false);
  const isDone = () => props.tool.result !== undefined;
  const isProvider = () => props.tool.name.startsWith('provider:');
  // The prefix is transport metadata, not part of the tool's name.
  const displayName = () => isProvider() ? props.tool.name.slice('provider:'.length) : props.tool.name;

  const prettyArgs = () => {
    try { return JSON.stringify(JSON.parse(props.tool.args ?? ''), null, 2); }
    catch { return props.tool.args ?? ''; }
  };

  const prettyResult = () => {
    try { return JSON.stringify(JSON.parse(props.tool.result ?? ''), null, 2); }
    catch { return props.tool.result ?? ''; }
  };

  return (
    <div class="rounded-lg border border-base-300 text-sm overflow-hidden">
      <button
        class="w-full flex items-center gap-2 px-3 py-2 hover:bg-base-300/40 transition-colors text-left"
        onClick={() => setOpen(o => !o)}
      >
        {/* status dot */}
        <span
          class={`size-2 rounded-full shrink-0 ${isDone()
            ? 'bg-success'
            : 'bg-warning animate-pulse'
            }`}
        />
        <span class="text-xs font-mono text-base-content/70">fn</span>
        <span class="font-semibold font-mono">{displayName()}</span>
        {/* Provider tools run server-side; the prefix only marks their origin. */}
        <Show when={isProvider()}>
          <span class="badge badge-accent badge-xs font-mono text-[10px]">provider</span>
        </Show>
        <Show when={props.tool.agentId !== mainInstanceId()}>
          <span class="badge badge-ghost badge-xs font-mono text-[10px] text-base-content/65 max-w-[10rem] truncate">
            {props.tool.agentId}
          </span>
        </Show>
        <Show when={!isDone()}>
          <span class="loading loading-dots loading-xs ml-1 text-base-content/65" />
        </Show>
        <span class="ml-auto text-base-content/60 text-xs">{open() ? '▲' : '▼'}</span>
      </button>

      <Show when={open()}>
        <div class="border-t border-base-300 divide-y divide-base-300">
          <Show when={props.tool.args}>
            <div class="px-3 py-2">
              <p class="text-xs text-base-content/65 mb-1">args</p>
              <pre class="text-xs font-mono bg-base-300/50 p-2 rounded overflow-x-auto whitespace-pre-wrap">
                {prettyArgs()}
              </pre>
            </div>
          </Show>
          <Show when={props.tool.result}>
            <div class="px-3 py-2">
              <p class="text-xs text-base-content/65 mb-1">result</p>
              <pre class="text-xs font-mono bg-base-300/50 p-2 rounded overflow-x-auto max-h-40 whitespace-pre-wrap">
                {prettyResult()}
              </pre>
            </div>
          </Show>
        </div>
      </Show>
    </div>
  );
}

// ─── Reasoning Row ────────────────────────────────────────────────────────────

function ThinkingRow(props: { entry: ThinkingEntry }) {
  // Open while the model is still thinking, so the wait is visibly doing
  // something; once done it collapses to a preview the user can reopen.
  const [openWhenDone, setOpenWhenDone] = createSignal(false);
  const open = () => !props.entry.done || openWhenDone();

  const preview = () => {
    const text = props.entry.text.replace(/\s+/g, ' ').trim();
    return text.length > 80 ? text.slice(0, 80) + '…' : text;
  };

  return (
    <div class="rounded-lg border border-base-300 text-sm overflow-hidden">
      <button
        class="w-full flex items-center gap-2 px-3 py-2 hover:bg-base-300/40 transition-colors text-left"
        aria-expanded={open()}
        onClick={() => props.entry.done && setOpenWhenDone(o => !o)}
      >
        {/* status dot */}
        <span
          class={`size-2 rounded-full shrink-0 ${props.entry.done
            ? 'bg-info'
            : 'bg-info animate-pulse'
            }`}
        />
        <span class="text-xs font-mono text-base-content/70">thinking</span>
        <Show when={!open()}>
          <span class="text-xs text-base-content/65 truncate flex-1 ml-1">
            {preview()}
          </span>
        </Show>
        <Show when={props.entry.agentId && props.entry.agentId !== mainInstanceId()}>
          <span class="badge badge-ghost badge-xs font-mono text-[10px] text-base-content/65 max-w-[10rem] truncate">
            {props.entry.agentId}
          </span>
        </Show>
        <Show when={!props.entry.done}>
          <span class="loading loading-dots loading-xs ml-1 text-base-content/65" />
        </Show>
        <span class="ml-auto shrink-0 text-base-content/60 text-xs">{open() ? '▲' : '▼'}</span>
      </button>

      <Show when={open()}>
        <div class="border-t border-base-300 px-3 py-2">
          <div class="max-h-40 overflow-y-auto text-xs text-base-content/60 whitespace-pre-wrap leading-relaxed">
            {props.entry.text}
          </div>
        </div>
      </Show>
    </div>
  );
}

// ─── Waiting Row ─────────────────────────────────────────────────────────────

// Elapsed wait as m:ss, e.g. 7000 -> "0:07".
function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${seconds.toString().padStart(2, '0')}`;
}

// Read-only status line: it reports that the model has gone silent, nothing
// to expand or click.
function WaitingRow(props: { agentId: string; elapsedMs: number }) {
  return (
    <div class="rounded-lg border border-base-300 text-sm overflow-hidden">
      <div class="w-full flex items-center gap-2 px-3 py-2">
        <span class="size-2 rounded-full shrink-0 bg-base-content/40 animate-pulse" />
        <span class="text-xs font-mono text-base-content/70">waiting</span>
        <span class="text-base-content/60">Waiting for the model</span>
        <Show when={props.agentId !== mainInstanceId()}>
          <span class="badge badge-ghost badge-xs font-mono text-[10px] text-base-content/65 max-w-[10rem] truncate">
            {props.agentId}
          </span>
        </Show>
        <span class="ml-auto shrink-0 text-xs font-mono text-base-content/65">{formatElapsed(props.elapsedMs)}</span>
      </div>
    </div>
  );
}

// ─── Subagent Section ─────────────────────────────────────────────────────────

function SubagentRow(props: { agentId: string; messages: ChatCompletionMessageParam[] }) {
  const [open, setOpen] = createSignal(false);
  const isActive = () => state.status === 'running';
  const lastMsg = () => {
    const last = props.messages[props.messages.length - 1];
    if (!last) return '';
    return typeof last.content === 'string' ? last.content : '';
  };

  return (
    <div class="rounded-lg border border-base-300 text-sm overflow-hidden">
      <button
        class="w-full flex items-center gap-2 px-3 py-2 hover:bg-base-300/40 transition-colors text-left"
        onClick={() => setOpen(o => !o)}
      >
        <span
          class={`size-2 rounded-full shrink-0 ${isActive() ? 'bg-info animate-pulse' : 'bg-info'
            }`}
        />
        <span class="text-xs font-mono text-base-content/70">instance</span>
        <span class="font-semibold truncate max-w-[12rem]">{props.agentId}</span>
        <Show when={!open()}>
          <span class="text-xs text-base-content/65 truncate flex-1 ml-1">
            {lastMsg().slice(0, 60)}{lastMsg().length > 60 ? '…' : ''}
          </span>
        </Show>
        <span class="ml-auto shrink-0 text-base-content/60 text-xs">{open() ? '▲' : '▼'}</span>
      </button>

      <Show when={open()}>
        <div class="border-t border-base-300 px-3 py-2 space-y-2 max-h-48 overflow-y-auto">
          <For each={props.messages}>
            {(msg) => (
              <>
                <Show when={messageArtifacts(msg).length > 0}>
                  <div class="flex flex-col gap-2 mb-2">
                    <For each={messageArtifacts(msg)}>
                      {(artifact) => <ArtifactCard artifact={artifact} />}
                    </For>
                  </div>
                </Show>
                <p class="text-xs text-base-content/70 leading-relaxed">
                  {typeof msg.content === 'string' ? msg.content : ''}
                </p>
              </>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}

// ─── Panel ────────────────────────────────────────────────────────────────────

export default function ActivityPanel() {
  const [open, setOpen] = createSignal(true);

  const toolCount = () => state.tools.length;
  const thinkingCount = () => state.thinking.length;
  const subagentIds = () => Object.keys(state.subagents);
  const waitingEntries = () => Object.entries(state.llmWaits);
  // Reasoning alone is activity: the panel must not stay hidden while the
  // model thinks and no tool has been called yet.
  const hasActivity = () => toolCount() > 0 || thinkingCount() > 0 || subagentIds().length > 0
    || waitingEntries().length > 0;
  const pendingTools = () => state.tools.filter(t => t.result === undefined).length;

  return (
    <Show when={hasActivity()}>
      <div class="rounded-xl border border-base-300 bg-base-200/60 overflow-hidden text-sm">
        {/* Header */}
        <button
          class="w-full flex items-center gap-2 px-4 py-2.5 hover:bg-base-300/40 transition-colors"
          onClick={() => setOpen(o => !o)}
        >
          <Show
            when={state.status === 'running'}
            fallback={
              <svg class="size-4 text-base-content/60" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M13 2 3 14h7l-1 8 10-12h-7l1-8Z" />
              </svg>
            }
          >
            <span class="loading loading-spinner loading-xs text-base-content/60" />
          </Show>
          <span class="font-medium text-base-content/80">Agent Activity</span>

          {/* live badges */}
          <Show when={state.status === 'running' && pendingTools() > 0}>
            <span class="badge badge-warning badge-xs gap-1">
              {pendingTools()} running
            </span>
          </Show>
          <Show when={subagentIds().length > 0}>
            <span class="badge badge-info badge-xs">
              {subagentIds().length} instance{subagentIds().length > 1 ? 's' : ''}
            </span>
          </Show>

          <span class="ml-auto text-base-content/60 text-xs">{open() ? '▲' : '▼'}</span>
        </button>

        {/* Body */}
        <Show when={open()}>
          <div class="px-3 pb-3 space-y-1.5 border-t border-base-300">
            {/* silent model */}
            <Show when={waitingEntries().length > 0}>
              <p class="text-xs text-base-content/65 pt-2 pb-1 uppercase tracking-wide">Waiting</p>
              <For each={waitingEntries()}>
                {([agentId, elapsedMs]) => <WaitingRow agentId={agentId} elapsedMs={elapsedMs} />}
              </For>
            </Show>

            {/* reasoning */}
            <Show when={thinkingCount() > 0}>
              <p class="text-xs text-base-content/65 pt-2 pb-1 uppercase tracking-wide">Thinking</p>
              <For each={state.thinking}>
                {(entry) => <ThinkingRow entry={entry} />}
              </For>
            </Show>

            {/* tools */}
            <Show when={toolCount() > 0}>
              <p class="text-xs text-base-content/65 pt-2 pb-1 uppercase tracking-wide">Tools</p>
              <For each={state.tools}>
                {(tool) => <ToolRow tool={tool} />}
              </For>
            </Show>

            {/* agent instances */}
            <Show when={subagentIds().length > 0}>
              <p class="text-xs text-base-content/65 pt-2 pb-1 uppercase tracking-wide">Agent instances</p>
              <For each={subagentIds()}>
                {(id) => (
                  <SubagentRow agentId={id} messages={state.subagents[id]} />
                )}
              </For>
            </Show>
          </div>
        </Show>
      </div>
    </Show>
  );
}
