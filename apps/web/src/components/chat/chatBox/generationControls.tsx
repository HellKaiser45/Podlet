import { For, Show } from "solid-js";
import { selectedAgent } from "../../../stores/chatInput.store";
import { agents } from "../../../stores/agent-builder.store";
import { modelKind, models } from "../../../stores/models.store";
import {
  defaultValue,
  isOverridden,
  overrides,
  setOverride,
  type GenerationKey,
} from "../../../stores/generation.store";

interface GenerationField {
  key: GenerationKey;
  label: string;
  width: string;
  numeric?: boolean;
}

/**
 * A single quiet row of per-message generation overrides for the selected
 * generator agent. It sits just above the composer's main row and only grows it
 * by one line. Each input is pre-filled with the agent default; editing one
 * marks it as a one-message override (primary label + reset ×), and the send
 * path drops anything empty or equal to the default.
 */
export default function GenerationControls() {
  const kind = () => {
    const agentId = selectedAgent();
    const agent = agentId ? agents()[agentId] : undefined;
    return modelKind(models()[agent?.model ?? ""]);
  };

  const fields = (): GenerationField[] => {
    switch (kind()) {
      case "video":
        return [
          { key: "seconds", label: "LEN", width: "w-14", numeric: true },
          { key: "size", label: "SIZE", width: "w-28" },
        ];
      case "image":
        return [
          { key: "size", label: "SIZE", width: "w-28" },
          { key: "count", label: "COUNT", width: "w-14", numeric: true },
        ];
      case "speech":
        return [{ key: "voice", label: "VOICE", width: "w-36" }];
      default:
        return [];
    }
  };

  const value = (key: GenerationKey) =>
    overrides()[key] ?? defaultValue(key) ?? "";

  return (
    <Show when={fields().length > 0}>
      <div class="flex flex-wrap items-center gap-3 border border-base-content/20 bg-base-200 px-2 py-1.5 mb-1 text-xs">
        <For each={fields()}>
          {(field) => {
            const id = `generation-${field.key}`;
            const overridden = () => isOverridden(field.key);
            return (
              <div class="flex items-center gap-1">
                <label
                  for={id}
                  class="text-[10px] font-mono uppercase tracking-wider select-none cursor-default"
                  classList={{
                    "text-primary": overridden(),
                    "text-base-content/70": !overridden(),
                  }}
                >
                  {field.label}
                </label>
                <input
                  id={id}
                  type="text"
                  inputMode={field.numeric ? "numeric" : "text"}
                  autocomplete="off"
                  spellcheck={false}
                  value={value(field.key)}
                  placeholder="default"
                  onInput={(e) => setOverride(field.key, e.currentTarget.value)}
                  class={`${field.width} bg-transparent border-b border-base-content/20
                    focus:border-primary focus:outline-none px-1 py-0.5 text-xs
                    placeholder:text-base-content/60`}
                  classList={{ "border-primary/40 text-primary": overridden() }}
                />
                <Show when={overridden()}>
                  <button
                    type="button"
                    aria-label={`Reset ${field.label.toLowerCase()} to agent default`}
                    title="Reset to agent default"
                    onClick={() => setOverride(field.key, undefined)}
                    class="flex items-center justify-center text-base-content/65 hover:text-error transition-colors"
                  >
                    <svg
                      xmlns="http://www.w3.org/2000/svg"
                      fill="none"
                      viewBox="0 0 24 24"
                      stroke-width="2.5"
                      stroke="currentColor"
                      class="size-3"
                    >
                      <path
                        stroke-linecap="round"
                        stroke-linejoin="round"
                        d="M6 18 18 6M6 6l12 12"
                      />
                    </svg>
                  </button>
                </Show>
              </div>
            );
          }}
        </For>
      </div>
    </Show>
  );
}
