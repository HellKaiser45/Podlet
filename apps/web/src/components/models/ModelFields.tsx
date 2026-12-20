import { type Component, For, Show, createSignal } from "solid-js";
import { keyNameForProvider } from "@podlet/types";
import type {
  ModelConfig,
  ModelCapabilities,
  ModelKind,
} from "../../stores/agent-builder.store";
import CapabilitiesInput from "./CapabilitiesInput";
import ApiKeyField from "./ApiKeyField";

export const INPUT_CLS =
  "input input-sm input-bordered w-full bg-base-100 font-mono text-xs";

export interface Draft {
  provider: string;
  model: string;
  /** `chat` is the absence of a kind: it is never sent as a value. */
  kind: ModelKind | "chat";
  api_key_name: string;
  base_url: string;
  temperature: string;
  capabilities: ModelCapabilities;
  request_body: string;
}

export const emptyDraft = (): Draft => ({
  provider: "",
  model: "",
  kind: "chat",
  api_key_name: "",
  base_url: "",
  temperature: "",
  capabilities: { image: false, video: false, audio: false, file: false },
  request_body: "",
});

export function fromConfig(cfg: ModelConfig | undefined): Draft {
  if (!cfg) return emptyDraft();
  return {
    provider: cfg.provider ?? "",
    model: cfg.model ?? "",
    kind: cfg.kind ?? "chat",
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
    request_body: cfg.request_body ? JSON.stringify(cfg.request_body, null, 2) : "",
  };
}

export type RequestBodyParse =
  | { ok: true; value: Record<string, unknown> | null }
  | { ok: false; error: string };

/**
 * The request body textarea holds free-form JSON. Empty means "no field at
 * all", so it parses to null rather than {}. Anything that is not a JSON
 * object is rejected: the value is merged into a request body.
 */
export function parseRequestBody(raw: string): RequestBodyParse {
  const text = raw.trim();
  if (text === "") return { ok: true, value: null };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return { ok: false, error: "invalid JSON: " + detail };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "request body must be a JSON object" };
  }
  return { ok: true, value: parsed as Record<string, unknown> };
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

export const KINDS: { label: string; value: ModelKind | "chat" }[] = [
  { label: "CHAT", value: "chat" },
  { label: "IMAGE", value: "image" },
  { label: "VIDEO", value: "video" },
  { label: "SPEECH", value: "speech" },
];

interface ModelFieldsProps {
  draft: Draft;
  patch: (p: Partial<Draft>) => void;
  nameDraft: string;
  onNameInput: (value: string) => void;
  nameError: boolean;
  editing: boolean;
  keyStatus: Record<string, boolean>;
  onKeySaved: () => void;
  /** True while the current kind came from detection, not from the user. */
  autoKind: boolean;
  /** Non-empty when detection found nothing to go on. */
  kindHint: string;
  onKindChange: (kind: ModelKind | "chat") => void;
  onModelBlur: () => void;
}

const ModelFields: Component<ModelFieldsProps> = (props) => {
  const [advanced, setAdvanced] = createSignal(false);

  const requestBodyError = () => {
    const result = parseRequestBody(props.draft.request_body);
    return result.ok ? "" : result.error;
  };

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
            <span class="text-[10px] text-base-content/65 font-mono">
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
            onBlur={() => props.onModelBlur()}
          />
        </Field>
      </div>

      <Field
        label="TYPE"
        extra={
          <Show when={props.autoKind}>
            <span class="text-[10px] font-mono text-base-content/65">
              {(KINDS.find((k) => k.value === props.draft.kind)?.label ??
                "CHAT") + " · auto"}
            </span>
          </Show>
        }
      >
        <div class="flex flex-wrap gap-1" role="group" aria-label="Model type">
          <For each={KINDS}>
            {(entry) => {
              const selected = () => props.draft.kind === entry.value;
              return (
                <button
                  type="button"
                  aria-pressed={selected()}
                  onClick={() => props.onKindChange(entry.value)}
                  class={`px-2 py-1 border text-[10px] font-bold uppercase tracking-widest font-mono transition-colors ${
                    selected()
                      ? "border-primary bg-primary/10 text-primary"
                      : "border-base-content/20 text-base-content/70 hover:border-base-content/40 hover:text-base-content/80"
                  }`}
                >
                  {entry.label}
                </button>
              );
            }}
          </For>
        </div>
        <div class="text-[10px] text-base-content/65 font-mono mt-1">
          What this model produces. Chat models answer; the others generate
          media and can be bound to an agent like any other model.
        </div>
        <Show when={props.kindHint !== ""}>
          <div class="text-[10px] text-base-content/65 font-mono">{props.kindHint}</div>
        </Show>
      </Field>

      <Field
        label="API_KEY"
        extra={
          <Show when={targetKey() !== ""}>
            <span
              class={`text-[10px] font-bold uppercase ${
                props.keyStatus[targetKey()]
                  ? "text-success"
                  : "text-base-content/65"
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
          isSet={props.keyStatus[targetKey()] === true}
          onSaved={props.onKeySaved}
        />
      </Field>

      <Field label="INPUTS">
        <CapabilitiesInput
          value={props.draft.capabilities}
          onChange={(capabilities) => props.patch({ capabilities })}
        />
      </Field>

      <Field label="REQUEST BODY">
        <textarea
          class="textarea textarea-bordered w-full bg-base-100 font-mono text-xs min-h-[72px]"
          aria-label="Request body JSON"
          aria-invalid={requestBodyError() !== ""}
          spellcheck={false}
          placeholder={'{"extra_body": {"enable_search": true}}'}
          value={props.draft.request_body}
          onInput={(e) =>
            props.patch({ request_body: e.currentTarget.value })
          }
        />
        <Show when={requestBodyError()}>
          <div class="text-[10px] font-bold uppercase text-error">
            {requestBodyError()}
          </div>
        </Show>
        <div class="text-[10px] text-base-content/65 font-mono mt-1">
          {'optional JSON merged into each request — e.g. {"extra_body": {"enable_search": true}}; empty leaves it unset'}
        </div>
      </Field>

      <div class="flex flex-col gap-2">
        <button
          type="button"
          class="text-[10px] font-bold uppercase tracking-widest text-base-content/65 hover:text-primary text-left"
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