import { type Component, Show, createEffect, createSignal, untrack } from "solid-js";
import { useNavigate } from "@solidjs/router";
import uuidv4 from "../../utils/uuid";
import {
  selectedAgent,
  selectedAgentId,
  pendingDelete,
  saveStatus,
  updateAgentField,
  renameAgent,
  confirmDelete,
  initiateChat,
} from "../../stores/agent-builder.store";
import { models, modelInputs, modelKind } from "../../stores/models.store";
import type { AgentGeneration } from "../../stores/agent-builder.store";
import { AgentAvatar } from "../ui/Avatar";
import { PanelFrame } from "../ui/PanelFrame";
import CapabilityToggles from "./CapabilityToggles";
import ThinkingSelector from "./ThinkingSelector";
import { INPUT_CLS } from "../models/ModelFields";
import { PromptSection } from "./PromptSection";
import {
  McpsSection,
  ModelSection,
  SkillsSection,
  SubAgentsSection,
} from "./ResourceSections";
import DeleteConfirmBanner from "./DeleteConfirmBanner";
import EmptyDetailState from "./EmptyDetailState";

const AgentDetail: Component = () => {
  const agent = selectedAgent;
  const navigate = useNavigate();

  const [idDraft, setIdDraft] = createSignal("");
  const [idError, setIdError] = createSignal(false);
  const [secondsError, setSecondsError] = createSignal(false);
  const [countError, setCountError] = createSignal(false);
  let idInputRef: HTMLInputElement | undefined;
  let renameInFlight = false;

  createEffect(() => {
    selectedAgentId();
    untrack(() => setIdDraft(agent()?.agentId ?? ""));
    setIdError(false);
    setSecondsError(false);
    setCountError(false);
  });

  const commitId = (userCommitted: boolean) => {
    const current = agent()?.agentId;
    if (!current || renameInFlight) return;
    const val = idDraft().trim();
    if (!val || val === current) {
      setIdDraft(current);
      setIdError(false);
      return;
    }
    if (!/^[a-zA-Z0-9_-]{1,58}$/.test(val)) {
      setIdError(true);
      if (userCommitted) {
        idInputRef?.focus();
      } else {
        setIdDraft(current);
      }
      return;
    }
    setIdError(false);
    renameInFlight = true;
    setIdDraft(val);
    renameAgent(val).then((ok) => {
      renameInFlight = false;
      if (!ok) {
        setIdDraft(agent()?.agentId ?? val);
      }
    });
  };

  const onIdKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Enter") {
      e.preventDefault();
      commitId(true);
      if (!idError()) idInputRef?.blur();
    } else if (e.key === "Escape") {
      e.preventDefault();
      setIdDraft(agent()?.agentId ?? "");
      setIdError(false);
      idInputRef?.blur();
    }
  };

  const onDescriptionBlur = (e: FocusEvent) => {
    const val = (e.target as HTMLTextAreaElement).value;
    updateAgentField({ agentDescription: val });
  };

  const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

  const summary = () => {
    const current = agent();
    if (!current) return "";
    return [
      current.model || "no model",
      plural(current.skills?.length ?? 0, "skill", "skills"),
      plural(current.mcps?.length ?? 0, "MCP", "MCPs"),
      plural(current.subAgents?.length ?? 0, "sub-agent", "sub-agents"),
    ].join(" · ");
  };

  const inputCount = () => {
    const config = models()[agent()?.model ?? ""];
    if (!config) return 0;
    const caps = modelInputs(config);
    return [caps.image, caps.video, caps.audio, caps.file].filter(Boolean).length;
  };

  const statusColor = () => {
    switch (saveStatus()) {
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

  const statusText = () => {
    switch (saveStatus()) {
      case "SAVED":
        return "SAVED";
      case "SAVING":
        return "SAVING...";
      case "ERROR":
        return "ERROR";
      default:
        return "";
    }
  };

  /** `image` / `video` / `speech` when the bound model generates media. */
  const agentKind = () => modelKind(models()[agent()?.model ?? ""]);
  const isGenerator = () => agentKind() !== "chat";

  /** Merges one key into `generation`; an empty value removes the key. */
  const commitGeneration = (
    key: keyof AgentGeneration,
    value: string | number | undefined,
  ) => {
    const next: AgentGeneration = { ...(agent()?.generation ?? {}) };
    if (value === undefined || value === "") {
      delete next[key];
    } else if (key === "seconds" || key === "count") {
      next[key] = Number(value);
    } else {
      next[key] = String(value).trim();
    }
    const hasAny = Object.keys(next).length > 0;
    void updateAgentField({ generation: hasAny ? next : null });
  };

  const commitSeconds = (raw: string) => {
    const value = raw.trim();
    if (value === "") {
      setSecondsError(false);
      commitGeneration("seconds", undefined);
      return;
    }
    const n = Number(value);
    if (!Number.isInteger(n) || n < 1) {
      setSecondsError(true);
      return;
    }
    setSecondsError(false);
    commitGeneration("seconds", n);
  };

  const commitCount = (raw: string) => {
    const value = raw.trim();
    if (value === "") {
      setCountError(false);
      commitGeneration("count", undefined);
      return;
    }
    const n = Number(value);
    if (!Number.isInteger(n) || n < 1 || n > 10) {
      setCountError(true);
      return;
    }
    setCountError(false);
    commitGeneration("count", n);
  };

  const GenerationFields: Component = () => (
    <div class="flex flex-col gap-3">
      <Show when={agentKind() === "image" || agentKind() === "video"}>
        <div class="flex flex-col gap-1">
          <span class="text-[10px] font-bold uppercase tracking-widest text-primary">
            SIZE
          </span>
          <input
            class={INPUT_CLS}
            aria-label="Generation size"
            placeholder="1024x1024"
            spellcheck={false}
            value={agent()?.generation?.size ?? ""}
            onBlur={(e) => commitGeneration("size", e.currentTarget.value)}
          />
          <span class="text-[10px] text-base-content/65 font-mono">
            Provider format; leave empty for the model default
          </span>
        </div>
      </Show>
      <Show when={agentKind() === "image"}>
        <div class="flex flex-col gap-1">
          <span class="text-[10px] font-bold uppercase tracking-widest text-primary">
            IMAGES PER MESSAGE
          </span>
          <input
            class={INPUT_CLS}
            type="number"
            min="1"
            max="10"
            step="1"
            aria-label="Images per message"
            aria-invalid={countError()}
            placeholder="1"
            value={agent()?.generation?.count ?? ""}
            onBlur={(e) => commitCount(e.currentTarget.value)}
          />
          <Show when={countError()}>
            <span class="text-[10px] text-error font-mono">
              Whole number, 1 to 10
            </span>
          </Show>
          <span class="text-[10px] text-base-content/65 font-mono">
            Images rendered per message; leave empty for the model default
          </span>
        </div>
      </Show>
      <Show when={agentKind() === "video"}>
        <div class="flex flex-col gap-1">
          <span class="text-[10px] font-bold uppercase tracking-widest text-primary">
            SECONDS
          </span>
          <input
            class={INPUT_CLS}
            type="number"
            min="1"
            step="1"
            aria-label="Generation seconds"
            aria-invalid={secondsError()}
            placeholder="5"
            spellcheck={false}
            value={agent()?.generation?.seconds ?? ""}
            onBlur={(e) => commitSeconds(e.currentTarget.value)}
          />
          <Show when={secondsError()}>
            <span class="text-[10px] text-error font-mono">
              Whole seconds only
            </span>
          </Show>
          <span class="text-[10px] text-base-content/65 font-mono">
            Clip length in whole seconds; leave empty for the model default
          </span>
        </div>
      </Show>
      <Show when={agentKind() === "speech"}>
        <div class="flex flex-col gap-1">
          <span class="text-[10px] font-bold uppercase tracking-widest text-primary">
            VOICE
          </span>
          <input
            class={INPUT_CLS}
            aria-label="Generation voice"
            placeholder="provider voice id"
            spellcheck={false}
            value={agent()?.generation?.voice ?? ""}
            onBlur={(e) => commitGeneration("voice", e.currentTarget.value)}
          />
          <span class="text-[10px] text-base-content/65 font-mono">
            Provider voice id; leave empty for the model default
          </span>
        </div>
      </Show>
    </div>
  );

  return (
    <Show
      when={selectedAgentId() !== null}
      fallback={<EmptyDetailState />}
    >
      <div class="flex h-full min-h-0 flex-col bg-base-100 border border-base-content/10">
        {/* Header: pinned, never scrolls */}
        <div class="shrink-0 border-b border-base-content/10 px-4 py-3">
          <div class="flex items-start gap-3">
            <AgentAvatar size="md" />
            <div class="flex min-w-0 flex-1 flex-col">
              <Show when={idError()}>
                <div id="agent-id-error" class="text-[10px] font-bold uppercase text-error leading-none mb-1">
                  ID: letters, digits, - and _ only, max 58
                </div>
              </Show>
              <input
                ref={(el) => (idInputRef = el)}
                class="w-full min-w-0 truncate text-lg font-bold font-mono bg-transparent border-none outline-none focus:outline-none px-0"
                aria-label="Agent ID"
                aria-invalid={idError()}
                aria-describedby={idError() ? "agent-id-error" : undefined}
                value={idDraft()}
                onInput={(e) => setIdDraft(e.currentTarget.value)}
                onBlur={() => commitId(false)}
                onKeyDown={onIdKeyDown}
                spellcheck={false}
              />
              <div class="truncate font-mono text-[10px] text-base-content/65">{summary()}</div>
            </div>
          </div>
          <textarea
            class="textarea textarea-bordered mt-2 w-full font-mono text-xs resize-none min-h-[48px] bg-base-200 focus:textarea-primary"
            value={agent()?.agentDescription ?? ""}
            onBlur={onDescriptionBlur}
            spellcheck={false}
            placeholder="AGENT_DESCRIPTION..."
            aria-label="Agent description"
          />
        </div>

        {/* Body: the only scroller of this column */}
        <div class="flex-1 min-h-0 overflow-y-auto overscroll-contain p-4 space-y-3">
          <ModelSection />

          <Show when={isGenerator()}>
            <PanelFrame type="subagent" title="Generation">
              <GenerationFields />
            </PanelFrame>
          </Show>

          <Show when={!isGenerator()}>
            <PanelFrame
              type="model"
              title="Model inputs"
              count={inputCount()}
              empty={!agent()?.model}
            >
              <CapabilityToggles />
            </PanelFrame>

            {/* Neutral panel styling: thinking is not a resource type. */}
            <PanelFrame type="subagent" title="Thinking">
              <ThinkingSelector />
            </PanelFrame>
          </Show>

          <PromptSection />

          <Show
            when={isGenerator()}
            fallback={
              <>
                <SkillsSection />

                <McpsSection />

                <SubAgentsSection />
              </>
            }
          >
            <div class="text-[10px] text-base-content/65 font-mono">
              This agent renders media from your message; tools, skills and
              sub-agents do not apply.
            </div>
          </Show>
        </div>

        <Show when={pendingDelete()}>
          <div class="shrink-0 px-4 pb-2">
            <DeleteConfirmBanner />
          </div>
        </Show>

        {/* Footer: pinned, holds the actions and the save status */}
        <div class="flex shrink-0 items-center gap-2 border-t border-base-content/10 px-4 py-2">
          <button
            class="btn btn-primary btn-sm text-xs"
            onClick={() => {
              const id = agent()?.agentId;
              if (id) {
                const runId = uuidv4();
                initiateChat(id);
                navigate("/chat/" + runId);
              }
            }}
          >
            START CHAT
          </button>
          <button
            class="btn btn-ghost btn-sm text-xs text-error hover:bg-error/10"
            onClick={confirmDelete}
          >
            DELETE
          </button>
          <span class={`ml-auto text-[10px] font-bold uppercase ${statusColor()}`}>
            {statusText()}
          </span>
        </div>
      </div>
    </Show>
  );
};

export default AgentDetail;