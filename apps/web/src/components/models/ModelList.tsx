import { type Component, For, Show, createMemo, createSignal } from "solid-js";
import {
  models,
  selectedModelName,
  selectModel,
  deleteModel,
} from "../../stores/models.store";
import { loadAll } from "../../stores/agent-builder.store";
import type { ModelConfig } from "../../stores/agent-builder.store";

const ModelRow: Component<{ name: string; config: ModelConfig }> = (props) => {
  const [confirming, setConfirming] = createSignal(false);
  const [busy, setBusy] = createSignal(false);

  const isSelected = () => selectedModelName() === props.name;

  const flags = createMemo(() => {
    const caps = props.config.capabilities;
    if (!caps) return [] as string[];
    return (["image", "video", "audio", "file"] as const).filter(
      (f) => caps[f]
    );
  });

  const tools = createMemo(() => props.config.provider_tools ?? []);

  const remove = async () => {
    setBusy(true);
    const error = await deleteModel(props.name);
    setBusy(false);
    if (error) return;
    setConfirming(false);
    if (selectedModelName() === props.name) selectModel(null);
    loadAll();
  };

  return (
    <div
      class={`cursor-pointer px-3 py-2 transition-colors ${
        isSelected()
          ? "border-l-2 border-primary bg-primary/5"
          : "border-l-2 border-transparent hover:bg-base-200"
      }`}
      onClick={() => selectModel(props.name)}
    >
      <div class="flex items-center gap-2">
        <span class="text-sm font-bold truncate flex-1 min-w-0">
          {props.name}
        </span>
        <Show
          when={confirming()}
          fallback={
            <button
              class="text-[9px] font-bold uppercase tracking-wider text-base-content/40 hover:text-error shrink-0"
              aria-label={`Delete ${props.name}`}
              onClick={(e) => {
                e.stopPropagation();
                setConfirming(true);
              }}
            >
              DELETE
            </button>
          }
        >
          <div class="flex items-center gap-1 shrink-0">
            <button
              class="btn btn-error btn-xs"
              disabled={busy()}
              onClick={(e) => {
                e.stopPropagation();
                remove();
              }}
            >
              CONFIRM
            </button>
            <button
              class="btn btn-ghost btn-xs"
              onClick={(e) => {
                e.stopPropagation();
                setConfirming(false);
              }}
            >
              CANCEL
            </button>
          </div>
        </Show>
      </div>

      <div class="text-[10px] text-base-content/40 truncate">
        {props.config.provider}
      </div>

      <Show when={flags().length > 0 || tools().length > 0}>
        <div class="flex flex-wrap gap-1 mt-1">
          <For each={flags()}>
            {(flag) => (
              <span class="border border-primary/40 px-1 text-[9px] font-bold uppercase tracking-wider text-primary">
                {flag}
              </span>
            )}
          </For>
          <For each={tools()}>
            {(tool) => (
              <span class="border border-base-content/20 px-1 text-[9px] font-bold uppercase tracking-wider text-base-content/50">
                {tool}
              </span>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
};

const ModelList: Component = () => {
  const entries = createMemo(() =>
    Object.entries(models()).sort(([a], [b]) => a.localeCompare(b))
  );

  return (
    <div class="flex flex-col h-full border border-base-content/10 bg-base-100">
      <div class="flex justify-between items-center px-3 py-2 border-b border-base-content/10 bg-base-100/50">
        <span class="text-[10px] font-bold uppercase tracking-widest text-primary">
          MODEL_REGISTRY
        </span>
        <div class="badge badge-ghost badge-xs font-bold">
          {entries().length} MODELS
        </div>
      </div>

      <div class="px-3 py-1.5 border-b border-base-content/10">
        <button
          class="btn btn-xs w-full uppercase tracking-[0.15em] font-bold btn-ghost border border-dashed border-base-content/20 hover:border-primary hover:text-primary hover:bg-primary/5 transition-all gap-1"
          onClick={() => selectModel(null)}
        >
          <span class="material-symbols-outlined text-sm">add</span>
          NEW_MODEL
        </button>
      </div>

      <div class="flex-1 overflow-y-auto">
        <For each={entries()}>
          {([name, config]) => <ModelRow name={name} config={config} />}
        </For>
      </div>
    </div>
  );
};

export default ModelList;