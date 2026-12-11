import { type Component, For, Show } from "solid-js";
import {
  selectedAgent,
  models,
  effectiveProviderTools,
  toggleProviderTools,
} from "../../stores/agent-builder.store";

/**
 * Provider-side tools (web search, code interpreter, …). They are declared on
 * the model itself, so the list comes from the bound model's `provider_tools`;
 * the agent only stores the on/off decision.
 */
const ProviderToolsSelector: Component = () => {
  const modelConfig = () => {
    const model = selectedAgent()?.model;
    return model ? models()[model] : undefined;
  };

  // The same map the gateway will read, so the UI can never show a tool the
  // request omits (or miss one it sends).
  const tools = () => effectiveProviderTools(selectedAgent(), modelConfig());
  const names = () => Object.keys(tools());

  return (
    <div>
      <Show
        when={names().length > 0}
        fallback={
          <div class="font-mono">
            <div class="text-[10px] text-base-content/40">
              this model declares no provider tools
            </div>
            <div class="text-[10px] text-base-content/40 mt-1">
              add them in the model editor
            </div>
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
                  onClick={() => toggleProviderTools(name)}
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

export default ProviderToolsSelector;