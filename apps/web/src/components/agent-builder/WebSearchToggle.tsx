import { type Component, Show } from "solid-js";
import { selectedAgent, updateAgentField } from "../../stores/agent-builder.store";

/**
 * Per-agent switch. The gateway turns it into LiteLLM's `web_search_options`
 * on every request this agent makes; whether the model accepts it is the
 * model's business, not ours.
 */
const WebSearchToggle: Component = () => {
  const checked = () => selectedAgent()?.web_search === true;

  return (
    <Show
      when={selectedAgent()}
      fallback={
        <div class="text-[10px] text-base-content/40 font-mono">
          select an agent first
        </div>
      }
    >
      <label class="flex items-start gap-2 cursor-pointer">
        <input
          type="checkbox"
          class="checkbox checkbox-xs checkbox-primary mt-0.5"
          aria-label="Web search"
          checked={checked()}
          onChange={(e) =>
            updateAgentField({ web_search: e.currentTarget.checked })
          }
        />
        <span class="flex flex-col gap-1">
          <span class="text-[10px] font-bold uppercase tracking-widest font-mono text-base-content/70">
            WEB_SEARCH
          </span>
          <span class="text-[10px] text-base-content/40 font-mono">
            Adds LiteLLM's web_search_options to every request for this agent.
            Only models that support it will accept the request.
          </span>
        </span>
      </label>
    </Show>
  );
};

export default WebSearchToggle;