import { onMount, Show } from "solid-js";
import { loadModels, selectedModelName, selectModel } from "../stores/models.store";
import ModelList from "../components/models/ModelList";
import ModelEditor from "../components/models/ModelEditor";

export default function Models() {
  onMount(() => {
    loadModels();
  });

  return (
    <div class="flex h-full min-h-0 overflow-hidden">
      {/* Left: Model List */}
      <div
        class={`border-r border-base-content/10 flex flex-col bg-base-100 overflow-hidden
         ${selectedModelName() ? "hidden md:flex" : "flex"}
         w-full md:w-4/12 lg:w-3/12`}
      >
        <ModelList />
      </div>

      {/* Right: Model Editor */}
      <div
        class={`flex-1 flex-col overflow-hidden
         ${selectedModelName() ? "flex" : "hidden md:flex"}`}
      >
        <Show when={selectedModelName()}>
          <div class="md:hidden border-b border-base-content/10 px-3 py-2">
            <button
              class="btn btn-ghost btn-sm gap-1 text-xs uppercase tracking-wider text-base-content/50 hover:text-primary"
              onClick={() => selectModel(null)}
            >
              <span class="material-symbols-outlined text-sm">arrow_back</span>
              BACK_TO_REGISTRY
            </button>
          </div>
        </Show>
        <ModelEditor />
      </div>
    </div>
  );
}