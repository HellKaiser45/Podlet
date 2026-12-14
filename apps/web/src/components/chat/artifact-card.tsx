import { For, Match, Show, Switch, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import type { GeneratedArtifact } from "../../types/artifacts";
import { callstreamandhandleevents, runId, state, stopStream } from "../../stores/chat.store";
import { selectedAgent as selectedChatAgent, setSelectedAgent } from "../../stores/chatInput.store";
import { addReference } from "../../stores/artifacts.store";
import { focusComposer } from "../../stores/composer.store";
import { agents, loadAgents } from "../../stores/agent-builder.store";
import { loadModels, modelKind, models } from "../../stores/models.store";
import { artifactFileUrl } from "../../utils/api/file.api";

/** Gateway stage ids are lowercase; these are the only three it sends. */
const STAGE_LABELS: Record<string, string> = {
  submitted: "SUBMITTED",
  rendering: "RENDERING",
  downloading: "DOWNLOADING",
};

const actionClass =
  "text-[10px] font-mono uppercase tracking-wider text-base-content/50 hover:text-primary transition-colors";

export default function ArtifactCard(props: { artifact: GeneratedArtifact }) {
  const [now, setNow] = createSignal(Date.now());
  const [lightbox, setLightbox] = createSignal(false);
  const [menuOpen, setMenuOpen] = createSignal(false);
  const [expanded, setExpanded] = createSignal(false);

  // One owner for the agents/model config this card reads: the Animate menu and
  // the image aspect ratio both need them, and the card can appear before the
  // dropdown on the chat surface has fetched anything.
  onMount(() => {
    if (Object.keys(models()).length === 0) void loadModels();
    if (Object.keys(agents()).length === 0) void loadAgents();
  });

  // Elapsed is derived locally from startedAt: the gateway's progress events are
  // too sparse to animate a clock. The interval only exists while pending.
  createEffect(() => {
    if (props.artifact.status !== "pending") return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    onCleanup(() => clearInterval(timer));
  });

  createEffect(() => {
    if (!lightbox()) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setLightbox(false);
    };
    window.addEventListener("keydown", onKey);
    onCleanup(() => window.removeEventListener("keydown", onKey));
  });

  const url = createMemo(() => {
    const id = runId();
    return id ? artifactFileUrl(id, props.artifact.path) : "";
  });

  const fileName = createMemo(() => {
    const parts = props.artifact.path.split("/");
    return parts[parts.length - 1] || props.artifact.id;
  });

  const stageLabel = createMemo(() => {
    const stage = props.artifact.stage;
    if (!stage) return "SUBMITTED";
    return STAGE_LABELS[stage.toLowerCase()] ?? stage.toUpperCase();
  });

  const elapsed = createMemo(() => {
    const startedAt = props.artifact.startedAt || Date.now();
    const totalS = Math.max(0, Math.round((now() - startedAt) / 1000));
    return `${Math.floor(totalS / 60)}:${String(totalS % 60).padStart(2, "0")}`;
  });

  const progressLine = createMemo(() => {
    const pct = props.artifact.pct;
    const percent = typeof pct === "number" ? ` ${Math.round(pct)}%` : "";
    return `${stageLabel()}${percent} · ${elapsed()}`;
  });

  // An image should occupy the frame it will finally fill: the agent's declared
  // "WxH" when there is one, a square otherwise.
  const aspectStyle = createMemo(() => {
    if (props.artifact.kind !== "image") return undefined;
    const agentId = selectedChatAgent();
    const size = agentId ? agents()[agentId]?.generation?.size : undefined;
    const match = /^(\d+)\s*[x×]\s*(\d+)$/.exec(size ?? "");
    return match ? { "aspect-ratio": `${match[1]} / ${match[2]}` } : undefined;
  });

  const pendingBoxClass = createMemo(() => {
    if (props.artifact.kind === "speech") return "h-12";
    if (props.artifact.kind === "video") return "aspect-video";
    return aspectStyle() ? "" : "aspect-square";
  });

  const videoAgents = createMemo(() =>
    Object.keys(agents()).filter(
      (id) => modelKind(models()[agents()[id]?.model ?? ""]) === "video",
    ),
  );

  function animateWith(agentId: string) {
    setSelectedAgent(agentId);
    addReference(props.artifact.path);
    setMenuOpen(false);
    focusComposer();
  }

  function retry() {
    if (state.status === "running") return;
    void callstreamandhandleevents(props.artifact.prompt);
  }

  const isLongError = createMemo(() => (props.artifact.error ?? "").length > 120);

  return (
    <div class="w-full">
      <Switch>
        {/* pending: a skeleton with the same footprint as the media it becomes */}
        <Match when={props.artifact.status === "pending"}>
          <div
            class={`relative w-full overflow-hidden rounded-lg border border-base-content/15 bg-base-300/40 ${pendingBoxClass()}`}
            style={aspectStyle()}
          >
            <div class="absolute inset-0 flex items-center justify-center px-4">
              <span class="text-[10px] font-mono uppercase tracking-wider text-base-content/40">
                {props.artifact.kind === "speech" ? "SYNTHESIZING" : "GENERATING"}
              </span>
            </div>
          </div>
          <div class="mt-1 flex items-center gap-2">
            <span class="text-[10px] font-mono uppercase tracking-wider text-base-content/50">
              {progressLine()}
            </span>
            <button
              class="ml-auto text-[10px] font-mono uppercase tracking-wider text-base-content/50 hover:text-error transition-colors"
              onClick={stopStream}
            >
              CANCEL
            </button>
          </div>
        </Match>

        {/* error: the error text where the media would be, plus a retry */}
        <Match when={props.artifact.status === "error"}>
          <div class="w-full rounded-lg border border-error/30 bg-error/5 p-3">
            <p
              class="text-[11px] font-mono leading-relaxed text-error/80"
              classList={{ "line-clamp-3": !expanded() }}
            >
              {props.artifact.error ?? "Generation failed."}
            </p>
            <Show when={isLongError()}>
              <button
                class="mt-1 text-[10px] font-mono uppercase tracking-wider text-error/60 hover:text-error"
                onClick={() => setExpanded((v) => !v)}
              >
                {expanded() ? "SHOW LESS" : "SHOW MORE"}
              </button>
            </Show>
            <div class="mt-2 flex items-center gap-2">
              <button
                class="text-[10px] font-mono uppercase tracking-wider text-base-content/60 hover:text-primary transition-colors"
                onClick={retry}
              >
                RETRY
              </button>
            </div>
          </div>
        </Match>

        {/* done: the media itself, in place of the skeleton */}
        <Match when={props.artifact.status === "done"}>
          <Show when={props.artifact.kind === "image"}>
            <img
              src={url()}
              alt={props.artifact.prompt}
              loading="lazy"
              class="w-full max-h-80 rounded-lg border border-base-content/15 object-contain cursor-zoom-in"
              onClick={() => setLightbox(true)}
            />
          </Show>
          <Show when={props.artifact.kind === "video"}>
            <video
              controls
              src={url()}
              class="w-full max-h-80 rounded-lg border border-base-content/15"
            />
          </Show>
          <Show when={props.artifact.kind === "speech"}>
            <audio controls src={url()} class="w-full" />
          </Show>

          <div class="mt-1 flex items-center gap-3">
            <a href={url()} target="_blank" rel="noopener" class={actionClass}>
              OPEN
            </a>
            <a href={url()} download={fileName()} class={actionClass}>
              DOWNLOAD
            </a>
            <Show when={props.artifact.kind === "image" && videoAgents().length > 0}>
              <div class="relative">
                <button class={actionClass} onClick={() => setMenuOpen((o) => !o)}>
                  ANIMATE ▸
                </button>
                <Show when={menuOpen()}>
                  <ul class="absolute left-0 bottom-full z-100 mb-1 w-48 p-1 menu menu-sm bg-base-200 border border-base-content/10 shadow-lg">
                    <For each={videoAgents()}>
                      {(agentId) => (
                        <li>
                          <a class="text-xs text-base-content/66" onClick={() => animateWith(agentId)}>
                            {agentId}
                          </a>
                        </li>
                      )}
                    </For>
                  </ul>
                </Show>
              </div>
            </Show>
            <Show when={typeof props.artifact.bytes === "number" && props.artifact.bytes! > 0}>
              <span class="ml-auto text-[10px] font-mono uppercase tracking-wider text-base-content/30">
                {Math.max(1, Math.round((props.artifact.bytes ?? 0) / 1024))} KB
              </span>
            </Show>
          </div>
        </Match>
      </Switch>

      {/* lightbox: the full image, click anywhere or Esc to close */}
      <Show when={lightbox()}>
        <div
          class="fixed inset-0 z-200 flex items-center justify-center bg-base-300/90 backdrop-blur-sm p-6 cursor-zoom-out"
          onClick={() => setLightbox(false)}
        >
          <img
            src={url()}
            alt={props.artifact.prompt}
            class="max-h-full max-w-full object-contain rounded-lg shadow-2xl"
          />
        </div>
      </Show>
    </div>
  );
}
