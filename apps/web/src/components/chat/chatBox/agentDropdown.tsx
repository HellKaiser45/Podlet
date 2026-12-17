import { createAsync, query, revalidate } from "@solidjs/router"
import { getAgents } from "../../../utils/api/agent.api"
import { For, Show, onMount, createEffect } from "solid-js"
import { selectedAgent, setSelectedAgent } from "../../../stores/chatInput.store"
import {
  models,
  loadModels,
  modelKind,
  modelGlyph,
} from "../../../stores/models.store"

const myAgents = query(async () => {
  return await getAgents()
}, "agents")

export default function AgentDropdown() {
  const agents = createAsync(() => myAgents())

  const firstAgentId = () => {
    const data = agents();
    return data ? Object.keys(data)[0] : null;
  };

  const currentAgent = () => selectedAgent() || firstAgentId();

  // IMG/VID/TTS for agents whose model generates media; blank for chat, but
  // still sized so every dropdown entry lines up.
  const glyph = (agentId: string) =>
    modelGlyph(modelKind(models()[agents()?.[agentId]?.model ?? ""]))

  onMount(() => {
    revalidate('agents')
    void loadModels()
  })

  // Auto-select first agent when data loads and none is selected
  const autoSelect = () => {
    const data = agents()
    if (!data) return
    if (selectedAgent()) return
    const firstId = Object.keys(data)[0]
    if (firstId) setSelectedAgent(firstId)
  }

  // Call autoSelect reactively without revalidating
  createEffect(autoSelect)

  return (
    <div class="flex gap-1">
      <p class="label text-xs opacity-50">TRANSMIT TO</p>
      <div class="dropdown dropdown-top dropdown-start">
        <div tabindex="0" role="button" class="btn btn-xs btn-ghost border border-base-content/20  w-28 justify-between">
          <span class="truncate">
            <Show
              when={agents()}
              fallback={<span class="block h-3 w-16 rounded bg-base-300/60 animate-pulse" aria-busy="true" aria-label="Loading agents" />}
            >
              {currentAgent()}
            </Show>
          </span>
        </div>
        <ul tabindex="-1" class="dropdown-content  menu menu-sm w-48 z-100 shadow-lg bg-base-200 border border-base-content/10  mb-2">
          <For each={Object.keys(agents() || {}).filter(id => id !== currentAgent())}>
            {(agentId) => (
              <li><a class="text-xs text-base-content/70 bg-base-200" onClick={() => {
                setSelectedAgent(agentId),
                  (document.activeElement as HTMLElement)?.blur();
              }}
              >
                <span class="flex w-full items-center gap-2">
                  <span class="flex-1 truncate">
                    {
                      agents()?.[agentId]?.agentId
                    }
                  </span>
                  <span class="w-7 shrink-0 text-right text-[9px] font-bold uppercase tracking-wider opacity-50">
                    {glyph(agentId)}
                  </span>
                </span>
              </a></li>
            )}
          </For>
        </ul>
      </div>
    </div>
  )
}
