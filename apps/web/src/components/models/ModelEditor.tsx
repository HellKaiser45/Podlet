import {
  type Component,
  Show,
  createEffect,
  createSignal,
  untrack,
} from "solid-js";
import {
  models,
  selectedModelName,
  selectModel,
  loadModels,
  createModel,
  updateModel,
  fetchSecretStatus,
} from "../../stores/models.store";
import { loadAll } from "../../stores/agent-builder.store";
import type { ModelPatch } from "../../stores/models.store";
import type { ModelConfig } from "../../stores/agent-builder.store";
import { keyNameForProvider } from "@podlet/types";
import ModelFields, {
  type Draft,
  emptyDraft,
  fromConfig,
  parseRequestBody,
} from "./ModelFields";

const NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const KEY_RE = /^[A-Z][A-Z0-9_]{0,63}$/;

type Status = "IDLE" | "SAVING" | "SAVED" | "ERROR";

const ModelEditor: Component = () => {
  const [nameDraft, setNameDraft] = createSignal("");
  const [draft, setDraft] = createSignal<Draft>(emptyDraft());
  const [hadCapabilities, setHadCapabilities] = createSignal(false);
  const [status, setStatus] = createSignal<Status>("IDLE");
  const [message, setMessage] = createSignal("");
  const [nameError, setNameError] = createSignal(false);
  const [keyStatus, setKeyStatus] = createSignal<Record<string, boolean>>({});

  let loadedFor: string | null | undefined = undefined;

  const editing = () => {
    const n = selectedModelName();
    return n !== null && models()[n] !== undefined;
  };

  const patch = (p: Partial<Draft>) => setDraft({ ...draft(), ...p });

  const refreshKeyStatus = async () => {
    setKeyStatus(await fetchSecretStatus());
  };

  createEffect(() => {
    const name = selectedModelName();
    untrack(() => {
      if (loadedFor === name) return;
      loadedFor = name;
      setStatus("IDLE");
      setMessage("");
      setNameError(false);
      if (name !== null) {
        const cfg = models()[name];
        setNameDraft(name);
        setHadCapabilities(!!cfg?.capabilities);
        setDraft(fromConfig(cfg));
      } else {
        setNameDraft("");
        setHadCapabilities(false);
        setDraft(emptyDraft());
      }
    });
    refreshKeyStatus();
  });

  const save = async () => {
    setMessage("");
    const wasEdit = editing();
    const name = wasEdit ? (selectedModelName() as string) : nameDraft().trim();
    if (!wasEdit && !NAME_RE.test(name)) {
      setNameError(true);
      setStatus("ERROR");
      setMessage("name: 1-64 chars, letters, digits, - and _ only");
      return;
    }
    const d = draft();
    const provider = d.provider.trim();
    const override = d.api_key_name.trim();
    if (!provider || !d.model.trim()) {
      setStatus("ERROR");
      setMessage("provider and model are required");
      return;
    }

    // Only a variable that differs from the one derived off the provider is
    // worth storing; litellm reads the derived one on its own otherwise.
    const derived = keyNameForProvider(provider);
    const hasOverride = override !== "" && override !== derived;
    if (hasOverride && !KEY_RE.test(override)) {
      setStatus("ERROR");
      setMessage("key variable must look like ALIBABA_API_KEY");
      return;
    }

    const config: ModelPatch = {
      provider,
      model: d.model.trim(),
    };
    if (hasOverride) config.api_key_name = override;
    else if (wasEdit) config.api_key_name = null;

    const baseUrl = d.base_url.trim();
    if (baseUrl !== "") config.base_url = baseUrl;
    else if (wasEdit) config.base_url = null;

    const temp = d.temperature.trim();
    if (temp !== "" && !Number.isNaN(Number(temp))) {
      config.temperature = Number(temp);
    } else if (wasEdit) {
      config.temperature = null;
    }
    const anyCap = Object.values(d.capabilities).some((v) => v === true);
    if (wasEdit ? anyCap || hadCapabilities() : anyCap) {
      config.capabilities = { ...d.capabilities };
    }

    // Empty textarea means the field is absent; on edit that clears it.
    const body = parseRequestBody(d.request_body);
    if (!body.ok) {
      setStatus("ERROR");
      setMessage(body.error);
      return;
    }
    if (body.value !== null) config.request_body = body.value;
    else if (wasEdit) config.request_body = null;

    setStatus("SAVING");
    // Never any nulls on create: they are only produced for edits above.
    const result = wasEdit
      ? await updateModel(name, config)
      : await createModel(name, config as ModelConfig);
    if (!result.ok) {
      setStatus("ERROR");
      setMessage(result.error);
      return;
    }
    await loadModels();
    if (!wasEdit) selectModel(name);
    setStatus("SAVED");
    loadAll();
    refreshKeyStatus();
  };

  const statusColor = () => {
    switch (status()) {
      case "SAVED":
        return "text-success";
      case "SAVING":
        return "text-warning";
      case "ERROR":
        return "text-error";
      default:
        return "";
    }
  };

  return (
    <div class="h-full overflow-y-auto flex flex-col bg-base-100 border border-base-content/10">
      <div class="flex items-center justify-between px-4 py-3 border-b border-base-content/10">
        <span class="text-[10px] font-bold uppercase tracking-widest text-primary">
          {editing() ? "EDIT_MODEL" : "NEW_MODEL"}
        </span>
        <div class="flex items-center gap-2">
          <Show when={status() !== "IDLE"}>
            <span class={`text-[10px] font-bold uppercase ${statusColor()}`}>
              {status() === "SAVING" ? "SAVING..." : status()}
            </span>
          </Show>
          <button class="btn btn-primary btn-sm text-xs" onClick={save}>
            SAVE
          </button>
        </div>
      </div>

      <Show when={status() === "ERROR" && message()}>
        <div class="px-4 py-2 border-b border-base-content/10 text-[10px] font-bold uppercase text-error">
          {message()}
        </div>
      </Show>

      <ModelFields
        draft={draft()}
        patch={patch}
        nameDraft={nameDraft()}
        onNameInput={(value) => {
          setNameDraft(value);
          setNameError(false);
        }}
        nameError={nameError()}
        editing={editing()}
        keyStatus={keyStatus()}
        onKeySaved={refreshKeyStatus}
      />
    </div>
  );
};

export default ModelEditor;