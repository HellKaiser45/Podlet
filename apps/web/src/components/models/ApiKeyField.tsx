import { type Component, Show, createSignal } from "solid-js";
import { saveSecret } from "../../stores/secrets.store";

interface ApiKeyFieldProps {
  /** The env var the value is written to. Empty when no provider is set yet. */
  name: string;
  disabled?: boolean;
  /** Whether the gateway already holds a value for this variable. */
  isSet?: boolean;
  onSaved: () => void;
}
/**
 * The value is read straight off the DOM node and cleared after the request, so
 * the secret never lives in a signal that outlives the save.
 */
const ApiKeyField: Component<ApiKeyFieldProps> = (props) => {
  const [status, setStatus] = createSignal<"IDLE" | "SAVING" | "SAVED" | "ERROR">(
    "IDLE"
  );
  const [message, setMessage] = createSignal("");
  let inputRef: HTMLInputElement | undefined;

  const submit = async () => {
    const value = inputRef?.value ?? "";
    if (!value) return;
    setMessage("");
    setStatus("SAVING");
    const error = await saveSecret(props.name, value);
    if (inputRef) inputRef.value = "";
    if (error) {
      setStatus("ERROR");
      setMessage(error);
      return;
    }
    setStatus("SAVED");
    props.onSaved();
  };

  return (
    <div class="flex flex-col gap-1">
      <div class="flex items-center gap-2">
        <span class="text-[10px] font-bold uppercase tracking-widest text-primary">
          API_KEY_VALUE
        </span>
        <Show when={status() === "SAVED"}>
          <span class="text-[10px] font-bold uppercase text-success">
            KEY_SAVED
          </span>
        </Show>
        <Show when={status() === "ERROR"}>
          <span class="text-[10px] font-bold uppercase text-error">
            {message()}
          </span>
        </Show>
      </div>
      <div class="flex items-center gap-2">
        <input
          ref={(el) => (inputRef = el)}
          type="password"
          autocomplete="off"
          spellcheck={false}
          class="input input-sm input-bordered w-full bg-base-100 font-mono text-xs"
          aria-label={`Value for ${props.name}`}
          placeholder="••••••••"
        />
        <button
          type="button"
          class="btn btn-ghost btn-sm text-xs border border-base-content/20 hover:border-primary hover:text-primary"
          disabled={props.disabled}
          onClick={submit}
        >
          SET_KEY
        </button>
      </div>
      <div class="flex flex-col gap-0.5 text-[10px] text-base-content/65 font-mono">
        <span>
          {props.isSet === true
            ? `${props.name}: •••••••• (masked)`
            : "Not set"}
        </span>
        <span>
          {props.disabled
            ? "enter a provider first"
            : `saved to .env as ${props.name}`}
        </span>
      </div>
    </div>
  );
};

export default ApiKeyField;