import { type Component, Show, createSignal } from "solid-js";
import { keyNameForProvider } from "@podlet/types";
import type {
  ModelConfig,
  ModelCapabilities,
} from "../../stores/agent-builder.store";
import CapabilitiesInput from "./CapabilitiesInput";
import ProviderToolsInput from "./ProviderToolsInput";
import ApiKeyField from "./ApiKeyField";

export const INPUT_CLS =
  "input input-sm input-bordered w-full bg-base-100 font-mono text-xs";

export interface Draft {
  provider: string;
  model: string;
  api_key_name: string;
  base_url: string;
  temperature: string;
  capabilities: ModelCapabilities;
  provider_tools: string[];
}

export const emptyDraft = (): Draft => ({
  provider: "",
  model: "",
  api_key_name: "",
  base_url: "",
  temperature: "",
  capabilities: { image: false, video: false, audio: false, file: false },
  provider_tools: [],
});

export function fromConfig(cfg: ModelConfig | undefined): Draft {
  if (!cfg) return emptyDraft();
  return {
    provider: cfg.provider ?? "",
    model: cfg.model ?? "",
    api_key_name: cfg.api_key_name ?? "",
    base_url: cfg.base_url ?? "",
    temperature:
      typeof cfg.temperature === "number" ? String(cfg.temperature) : "",
    capabilities: {
      image: cfg.capabilities?.image ?? false,
      video: cfg.capabilities?.video ?? false,
      audio: cfg.capabilities?.audio ?? false,
      file: cfg.capabilities?.file ?? false,
    },
    provider_tools: [...(cfg.provider_tools ?? [])],
  };
}

const Field: Component<{ label: string; extra?: any; children: any }> = (
  props
) => (
  <div class="flex flex-col gap-1">
    <div class="flex items-center gap-2">
      <span class="text-[10px] font-bold uppercase tracking-widest text-primary">
        {props.label}
      </span>
      {props.extra}
    </div>
    {props.children}
  </div>
);

interface ModelFieldsProps {
  draft: Draft;
  patch: (p: Partial<Draft>) => void;
  nameDraft: string;
  onNameInput: (value: string) => void;
  nameError: boolean;
  editing: boolean;
  keyStatus: Record<string, boolean>;
  onKeySaved: () => void;
}

const ModelFields: Component<ModelFieldsProps> = (props) => {
  const [advanced, setAdvanced] = createSignal(false);

  // The variable litellm reads for this provider, e.g. openrouter ->
  // OPENROUTER_API_KEY. Empty while the provider field is empty.
  const derivedKey = () => {
    const provider = props.draft.provider.trim();
    return provider === "" ? "" : keyNameForProvider(provider);
  };
  const overrideKey = () => props.draft.api_key_name.trim();
  const targetKey = () => overrideKey() || derivedKey();

  return (
    <div class="px-4 py-3 flex flex-col gap-3 border-b border-base-content/10">
      <Field
        label="NAME"
        extra={
          <Show when={props.editing}>
            <span class="text-[10px] text-base-content/40 font-mono">
              name cannot be changed
            </span>
          </Show>
        }
      >
        <input
          class={INPUT_CLS}
          aria-label="Model name"
          aria-invalid={props.nameError}
          placeholder="my-model"
          spellcheck={false}
          disabled={props.editing}
          value={props.nameDraft}
          onInput={(e) => props.onNameInput(e.currentTarget.value)}
        />
      </Field>

      <div class="grid grid-cols-2 gap-3">
        <Field label="PROVIDER">
          <input
            class={INPUT_CLS}
            aria-label="Provider"
            placeholder="openai"
            spellcheck={false}
            value={props.draft.provider}
            onInput={(e) => props.patch({ provider: e.currentTarget.value })}
          />
        </Field>
        <Field label="MODEL">
          <input
            class={INPUT_CLS}
            aria-label="Model identifier"
            placeholder="qwen3.8-max"
            spellcheck={false}
            value={props.draft.model}
            onInput={(e) => props.patch({ model: e.currentTarget.value })}
          />
        </Field>
      </div>

      <Field
        label="API_KEY"
        extra={
          <Show when={targetKey() !== ""}>
            <span
              class={`text-[10px] font-bold uppercase ${
                props.keyStatus[targetKey()]
                  ? "text-success"
                  : "text-base-content/40"
              }`}
            >
              {props.keyStatus[targetKey()] ? "KEY_SET" : "KEY_NOT_SET"}
            </span>
          </Show>
        }
      >
        <ApiKeyField
          name={targetKey()}
          disabled={targetKey() === ""}
          onSaved={props.onKeySaved}
        />
      </Field>

      <Field label="INPUTS">
        <CapabilitiesInput
          value={props.draft.capabilities}
          onChange={(capabilities) => props.patch({ capabilities })}
        />
      </Field>

      <Field label="PROVIDER_TOOLS">
        <ProviderToolsInput
          tools={props.draft.provider_tools}
          onChange={(provider_tools) => props.patch({ provider_tools })}
        />
      </Field>

      <div class="flex flex-col gap-2">
        <button
          type="button"
          class="text-[10px] font-bold uppercase tracking-widest text-base-content/40 hover:text-primary text-left"
          onClick={() => setAdvanced(!advanced())}
        >
          {advanced() ? "▾" : "▸"} ADVANCED
        </button>

        <Show when={advanced()}>
          <div class="flex flex-col gap-3">
            <Field label="BASE_URL">
              <input
                class={INPUT_CLS}
                aria-label="Base URL"
                placeholder="https://api.example.com/v1"
                spellcheck={false}
                value={props.draft.base_url}
                onInput={(e) =>
                  props.patch({ base_url: e.currentTarget.value })
                }
              />
            </Field>
            <Field label="KEY VARIABLE">
              <input
                class={INPUT_CLS}
                aria-label="API key env var override"
                placeholder={
                  derivedKey() === "" ? "OPENROUTER_API_KEY" : derivedKey()
                }
                spellcheck={false}
                value={props.draft.api_key_name}
                onInput={(e) =>
                  props.patch({ api_key_name: e.currentTarget.value })
                }
              />
            </Field>
            <Field label="TEMPERATURE">
              <input
                type="number"
                step="0.1"
                min="0"
                max="2"
                class={INPUT_CLS}
                aria-label="Temperature"
                placeholder="0.7"
                value={props.draft.temperature}
                onInput={(e) =>
                  props.patch({ temperature: e.currentTarget.value })
                }
              />
            </Field>
          </div>
        </Show>
      </div>
    </div>
  );
};

export default ModelFields;