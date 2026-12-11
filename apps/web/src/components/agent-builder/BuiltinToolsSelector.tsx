import { type Component, For, Show } from "solid-js";
import {
  selectedAgent,
  modelCapabilities,
  effectiveBuiltinTools,
  toggleBuiltinTool,
} from "../../stores/agent-builder.store";

/**
 * Provider-side tools (web search, code interpreter, …). They are discovered per
 * model, so the list comes from the capabilities endpoint rather than a local
 * catalogue; the agent only stores the on/off decision.
 */
const BuiltinToolsSelector: Component = () => {
  const caps = () => {
    const model = selectedAgent()?.model;
    return model ? modelCapabilities()[model] : undefined;
  };

  // The same map the gateway will read, so the UI can never show a tool the
  // request omits (or miss one it sends).
  const tools = () => effectiveBuiltinTools(selectedAgent(), caps());
  const names = () => Object.keys(tools());

  return (
    <div>
      <Show
        when={names().length > 0}
        fallback={
          <div class="text-[10px] text-base-content/40 font-mono">
            none discovered for this model
          </div>
        }
      >
        <div class="flex flex-wrap gap-1" role="group" aria-label="Provider tools">
          <For each={names()}>
            {(name) => {
              const enabled = () => tools()[name];
              return (
                <button
                  type="button"
                  aria-pressed={enabled()}
                  onClick={() => toggleBuiltinTool(name)}
                  class={`px-2 py-1 border text-[10px] font-bold uppercase tracking-widest font-mono transition-colors ${
                    enabled()
                      ? "border-primary bg-primary/10 text-primary"
                      : "border-base-content/20 text-base-content/50 hover:border-base-content/40 hover:text-base-content/80"
                  }`}
                >
                  {name}
                </button>
              );
            }}
          </For>
        </div>
        <div class="text-[10px] text-base-content/40 mt-1.5 font-mono">
          executed by the provider — shown in the activity timeline
        </div>
      </Show>
    </div>
  );
};

export default BuiltinToolsSelector;