import { type Component, createSignal, Show, For } from "solid-js";
import {
  selectedAgent,
  models,
  modelCapabilities,
  updateAgentField,
  type ModelCapabilities,
} from "../../stores/agent-builder.store";

/** Capability flags rendered as tiny uppercase mono badges. */
function capabilityBadges(caps: Record<string, ModelCapabilities> | undefined, name: string) {
  const c = caps?.[name];
  if (!c) return [];
  const out: string[] = [];
  if (c.supports_vision) out.push("vision");
  if (c.supports_audio_input) out.push("audio");
  if (c.supports_pdf_input) out.push("pdf");
  if (c.supports_video_input) out.push("video");
  if (c.supports_reasoning) out.push("reasoning");
  // Output generation is a separate axis from input support: a model can take
  // images without being able to make them.
  if (c.generation?.image) out.push("image-gen");
  if (c.generation?.speech) out.push("speech-gen");
  if (c.generation?.video) out.push("video-gen");
  // Provider-side tools are listed as-is; there is no local catalogue to map
  // them to a friendlier label.
  for (const tool of c.builtin_tools ?? []) out.push(tool);
  return out;
}
const ModelSelector: Component = () => {
  const [open, setOpen] = createSignal(false);

  const currentModel = () => {
    const m = selectedAgent()?.model;
    if (!m) return null;
    return models()[m];
  };

  const select = (name: string) => {
    updateAgentField({ model: name });
    setOpen(false);
  };

  return (
    <div class="relative">
      <button
        onClick={() => setOpen(!open())}
        class="w-full text-left px-3 py-1.5 bg-base-200 border border-base-content/10 text-sm font-mono flex items-center justify-between hover:border-primary/50 transition-colors"
      >
        <Show
          when={currentModel()}
          fallback={<span class="text-base-content/30">SELECT_MODEL</span>}
        >
          {(m) => (
            <span>
              {m().model}{" "}
              <span class="text-base-content/40 text-xs ml-1">({m().provider})</span>
            </span>
          )}
        </Show>
        <span class="material-symbols-outlined" style={{ "font-size": "16px" }}>
          {open() ? "expand_less" : "expand_more"}
        </span>
      </button>
      <Show when={open()}>
        <div class="absolute z-40 left-0 right-0 mt-1 bg-base-200 border border-base-content/10 shadow-lg max-h-48 overflow-y-auto">
          <For each={Object.entries(models())}>
            {([name, config]) => (
              <button
                onClick={() => select(name)}
                class={`w-full text-left px-3 py-2 text-sm font-mono hover:bg-primary/10 transition-colors ${
                  selectedAgent()?.model === name
                    ? "text-primary bg-primary/5"
                    : "text-base-content"
                }`}
              >
                <div class="font-bold">{config.model}</div>
                <div class="text-[10px] text-base-content/40 flex items-center gap-1 flex-wrap">
                  <span>{config.provider}</span>
                  <For each={capabilityBadges(modelCapabilities(), name)}>
                    {(cap) => (
                      <span class="uppercase tracking-wide text-[9px] px-1 border border-base-content/20 text-base-content/50">
                        {cap}
                      </span>
                    )}
                  </For>
                </div>
              </button>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
};

export default ModelSelector;
