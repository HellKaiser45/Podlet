import { type Component, For, Show } from "solid-js";
import {
  selectedAgent,
  setSaveStatus,
  type ModelCapabilities,
} from "../../stores/agent-builder.store";
import {
  models,
  modelInputs,
  setModelCapability,
} from "../../stores/models.store";

const FLAGS: { flag: keyof ModelCapabilities; label: string; aria: string }[] = [
  { flag: "image", label: "IMAGE", aria: "Model accepts images" },
  { flag: "video", label: "VIDEO", aria: "Model accepts video" },
  { flag: "audio", label: "AUDIO", aria: "Model accepts audio" },
  { flag: "file", label: "FILE", aria: "Model accepts files" },
];

/** Input capabilities of the selected agent's model. Nothing is auto-detected. */
const CapabilityToggles: Component = () => {
  const modelName = () => selectedAgent()?.model ?? "";
  const inputs = () => modelInputs(models()[modelName()]);

  return (
    <Show
      when={modelName()}
      fallback={
        <div class="text-[10px] text-base-content/40 font-mono">
          select a model first
        </div>
      }
    >
      <div
        class="grid grid-cols-2 md:grid-cols-4 gap-1.5"
        role="group"
        aria-label="Model inputs"
      >
        <For each={FLAGS}>
          {(entry) => (
            <label class="flex items-center gap-1.5 px-2 py-1 bg-base-200 border border-base-content/10 cursor-pointer">
              <input
                type="checkbox"
                class="checkbox checkbox-xs checkbox-primary"
                aria-label={entry.aria}
                checked={inputs()[entry.flag]}
                onChange={(e) => {
                  const checked = e.currentTarget.checked;
                  setSaveStatus("SAVING");
                  void setModelCapability(modelName(), entry.flag, checked).then(
                    (result) => setSaveStatus(result.ok ? "SAVED" : "ERROR")
                  );
                }}
              />
              <span class="text-[10px] font-bold uppercase tracking-widest font-mono text-base-content/70">
                {entry.label}
              </span>
            </label>
          )}
        </For>
      </div>
      <div class="text-[10px] text-base-content/40 mt-1.5 font-mono">
        Set what this model accepts. Nothing is detected; these are saved on the
        model, not the agent.
      </div>
    </Show>
  );
};

export default CapabilityToggles;