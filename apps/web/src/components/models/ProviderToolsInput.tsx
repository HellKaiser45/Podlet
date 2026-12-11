import { type Component, For, Show, createSignal } from "solid-js";

interface ProviderToolsInputProps {
  tools: string[];
  onChange: (next: string[]) => void;
}

const ProviderToolsInput: Component<ProviderToolsInputProps> = (props) => {
  const [value, setValue] = createSignal("");
  const [error, setError] = createSignal("");

  const add = () => {
    const name = value().trim();
    if (!name) {
      setValue("");
      return;
    }
    if (/\s/.test(name)) {
      setError("tool names cannot contain whitespace");
      return;
    }
    setError("");
    setValue("");
    if (props.tools.includes(name)) return;
    props.onChange([...props.tools, name]);
  };

  const remove = (name: string) => {
    props.onChange(props.tools.filter((t) => t !== name));
  };

  return (
    <div class="flex flex-col gap-2">
      <Show when={props.tools.length > 0}>
        <div class="flex flex-wrap gap-1">
          <For each={props.tools}>
            {(name) => (
              <span class="flex items-center gap-1 border border-primary/40 bg-primary/10 px-2 py-0.5 text-[10px] font-bold uppercase tracking-widest font-mono text-primary">
                {name}
                <button
                  type="button"
                  class="text-primary/60 hover:text-error"
                  aria-label={`Remove ${name}`}
                  onClick={() => remove(name)}
                >
                  x
                </button>
              </span>
            )}
          </For>
        </div>
      </Show>

      <div class="flex items-center gap-2">
        <input
          class="input input-sm input-bordered w-full bg-base-100 font-mono text-xs"
          aria-label="Provider tool name"
          placeholder="web_search"
          value={value()}
          spellcheck={false}
          onInput={(e) => setValue(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              add();
            }
          }}
        />
        <button
          type="button"
          class="btn btn-ghost btn-sm text-xs border border-base-content/20 hover:border-primary hover:text-primary"
          onClick={add}
        >
          ADD
        </button>
      </div>

      <Show when={error()}>
        <div class="text-[10px] font-bold uppercase text-error">{error()}</div>
      </Show>
    </div>
  );
};

export default ProviderToolsInput;