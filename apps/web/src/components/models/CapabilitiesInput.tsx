import { type Component, For } from "solid-js";
import type { ModelCapabilities } from "../../stores/agent-builder.store";

const FLAGS: (keyof ModelCapabilities)[] = ["image", "video", "audio", "file"];

interface CapabilitiesInputProps {
  value: ModelCapabilities;
  onChange: (next: ModelCapabilities) => void;
}

const CapabilitiesInput: Component<CapabilitiesInputProps> = (props) => (
  <div>
    <div class="flex flex-wrap gap-3">
      <For each={FLAGS}>
        {(flag) => (
          <label class="flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-widest text-base-content/60">
            <input
              type="checkbox"
              class="checkbox checkbox-xs checkbox-primary"
              checked={props.value[flag]}
              onChange={(e) =>
                props.onChange({
                  ...props.value,
                  [flag]: e.currentTarget.checked,
                })
              }
            />
            {flag}
          </label>
        )}
      </For>
    </div>
    <div class="text-[10px] text-base-content/40 font-mono mt-1">
      Set what this model accepts. Nothing is detected.
    </div>
  </div>
);

export default CapabilitiesInput;