import { type Component, For } from "solid-js";
import {
  selectedAgent,
  updateAgentField,
  type AgentThinking,
} from "../../stores/agent-builder.store";

const LEVELS: { label: string; value: AgentThinking; hint: string }[] = [
  { label: "DEFAULT", value: "default", hint: "provider default — nothing sent" },
  { label: "NONE", value: "none", hint: "thinking off where supported" },
  { label: "LOW", value: "low", hint: "reasoning_effort: low" },
  { label: "MED", value: "medium", hint: "reasoning_effort: medium" },
  { label: "HIGH", value: "high", hint: "reasoning_effort: high" },
];

const ThinkingSelector: Component = () => {
  const current = () => selectedAgent()?.thinking ?? "default";
  const hint = () => LEVELS.find((l) => l.value === current())?.hint ?? "";

  return (
    <div>
      <div class="flex flex-wrap gap-1" role="group" aria-label="Thinking level">
        <For each={LEVELS}>
          {(level) => {
            const selected = () => current() === level.value;
            return (
              <button
                type="button"
                aria-pressed={selected()}
                onClick={() => updateAgentField({ thinking: level.value })}
                class={`px-2 py-1 border text-[10px] font-bold uppercase tracking-widest font-mono transition-colors ${
                  selected()
                    ? "border-primary bg-primary/10 text-primary"
                    : "border-base-content/20 text-base-content/50 hover:border-base-content/40 hover:text-base-content/80"
                }`}
              >
                {level.label}
              </button>
            );
          }}
        </For>
      </div>
      <div class="text-[10px] text-base-content/40 mt-1.5 font-mono">{hint()}</div>
    </div>
  );
};

export default ThinkingSelector;