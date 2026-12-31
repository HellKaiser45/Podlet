import { For, Show, createSignal, type JSX } from 'solid-js';
import { PanelFrame } from '../ui/PanelFrame';
import { ResourceChip } from '../ui/Chip';
import { PlusIcon, type ResourceType } from '../ui/icons/resource-icons';
import { AssignmentPicker, type PickerItem } from './AssignmentPicker';
import { ModelDialogContent } from '../editor/ModelDialogContent';
import { McpDialogContent } from '../editor/McpDialogContent';
import { SkillDialogContent } from '../editor/SkillDialogContent';
import {
  agents,
  createNewAgent,
  otherAgents,
  selectedAgent,
  selectedAgentId,
  selectAgent,
  updateAgentField,
} from '../../stores/agent-builder.store';
import { mcps, skills } from '../../stores/resources.store';
import { models } from '../../stores/models.store';

interface ChipRowProps {
  type: ResourceType;
  names: string[];
  emptyLabel: string;
  addLabel: string;
  isMissing: (name: string) => boolean;
  onEdit: (name: string) => void;
  onRemove: (name: string) => void;
  onAdd: () => void;
}

/** Every assignment of one section: one chip per item, then the + Add button. */
function ChipRow(props: ChipRowProps): JSX.Element {
  return (
    <div class="flex flex-wrap items-center gap-2">
      <Show
        when={props.names.length > 0}
        fallback={<div class="text-[11px] text-base-content/65">{props.emptyLabel}</div>}
      >
        <For each={props.names}>
          {(name) => (
            <ResourceChip
              type={props.type}
              name={name}
              status={props.isMissing(name) ? 'missing' : undefined}
              onEdit={() => props.onEdit(name)}
              onRemove={() => props.onRemove(name)}
            />
          )}
        </For>
      </Show>
      <button
        type="button"
        class="btn btn-ghost btn-xs h-[26px] gap-1.5 rounded-none border border-dashed border-secondary/40 text-secondary"
        onClick={props.onAdd}
      >
        <PlusIcon class="size-3.5" aria-hidden="true" />
        {props.addLabel}
      </button>
    </div>
  );
}

// ─── Model ───────────────────────────────────────────────────────────────────

export function ModelSection() {
  const [pickerOpen, setPickerOpen] = createSignal(false);
  const [editorOpen, setEditorOpen] = createSignal(false);
  const [editorName, setEditorName] = createSignal<string | null>(null);
  const [editorFrom, setEditorFrom] = createSignal<string | null>(null);

  const current = () => selectedAgent()?.model ?? '';
  const names = () => (current() ? [current()] : []);
  const isMissing = (name: string) => !models()[name];
  const available = (): PickerItem[] =>
    Object.entries(models())
      .filter(([name]) => name !== current())
      .map(([name, config]) => ({ name, hint: config?.provider }));

  const assign = (name: string) => {
    if (name) void updateAgentField({ model: name });
  };

  const openPicker = () => {
    setEditorOpen(false);
    setPickerOpen(true);
  };

  const openEditor = (name: string | null) => {
    setEditorFrom(name);
    setEditorName(name);
    setEditorOpen(true);
  };

  const closeEditor = () => {
    setEditorOpen(false);
    setEditorName(null);
    setEditorFrom(null);
  };

  const onSaved = (name: string) => {
    const from = editorFrom();
    if (!from || name !== from) assign(name);
    closeEditor();
    setPickerOpen(false);
  };

  const onDeleted = (name: string) => {
    if (current() === name) void updateAgentField({ model: '' });
    closeEditor();
    setPickerOpen(false);
  };

  return (
    <PanelFrame type="model" title="Model" count={names().length} empty={names().length === 0}>
      <ChipRow
        type="model"
        names={names()}
        emptyLabel="No model selected"
        addLabel={current() ? 'Change' : 'Add'}
        isMissing={isMissing}
        onEdit={(name) => openEditor(name)}
        onRemove={() => void updateAgentField({ model: '' })}
        onAdd={openPicker}
      />
      <AssignmentPicker
        open={pickerOpen()}
        type="model"
        title="Add model"
        items={available()}
        emptyLabel="No models available"
        createLabel="Create new model"
        onPick={(name) => {
          assign(name);
          setPickerOpen(false);
        }}
        onCreate={() => openEditor(null)}
        onClose={() => setPickerOpen(false)}
      />
      <ModelDialogContent
        open={editorOpen()}
        name={editorName()}
        onClose={closeEditor}
        onSaved={onSaved}
        onDeleted={onDeleted}
      />
    </PanelFrame>
  );
}

// ─── Skills ──────────────────────────────────────────────────────────────────

export function SkillsSection() {
  const [pickerOpen, setPickerOpen] = createSignal(false);
  const [editorOpen, setEditorOpen] = createSignal(false);
  const [editorName, setEditorName] = createSignal<string | null>(null);
  const [editorFrom, setEditorFrom] = createSignal<string | null>(null);

  const names = () => selectedAgent()?.skills ?? [];
  const isMissing = (name: string) => !skills().some((skill) => skill.name === name);
  const available = (): PickerItem[] =>
    skills()
      .filter((skill) => !names().includes(skill.name))
      .map((skill) => ({ name: skill.name, hint: skill.description }));

  const assign = (name: string) => {
    if (!name || names().includes(name)) return;
    void updateAgentField({ skills: [...names(), name] });
  };

  const remove = (name: string) => {
    void updateAgentField({ skills: names().filter((entry) => entry !== name) });
  };

  const rename = (from: string, to: string) => {
    void updateAgentField({ skills: names().map((entry) => (entry === from ? to : entry)) });
  };

  const openEditor = (name: string | null) => {
    setEditorFrom(name);
    setEditorName(name);
    setEditorOpen(true);
  };

  const closeEditor = () => {
    setEditorOpen(false);
    setEditorName(null);
    setEditorFrom(null);
  };

  const onSaved = (name: string) => {
    const from = editorFrom();
    if (from) {
      if (name !== from) rename(from, name);
    } else {
      assign(name);
    }
    closeEditor();
    setPickerOpen(false);
  };

  const onDeleted = (name: string) => {
    remove(name);
    closeEditor();
    setPickerOpen(false);
  };

  return (
    <PanelFrame type="skill" title="Skills" count={names().length} empty={names().length === 0}>
      <ChipRow
        type="skill"
        names={names()}
        emptyLabel="No skills added"
        addLabel="Add"
        isMissing={isMissing}
        onEdit={(name) => openEditor(name)}
        onRemove={remove}
        onAdd={() => setPickerOpen(true)}
      />
      <AssignmentPicker
        open={pickerOpen()}
        type="skill"
        title="Add skill"
        items={available()}
        emptyLabel="No skills available"
        createLabel="Create new skill"
        onPick={(name) => {
          assign(name);
          setPickerOpen(false);
        }}
        onCreate={() => openEditor(null)}
        onClose={() => setPickerOpen(false)}
      />
      <SkillDialogContent
        open={editorOpen()}
        name={editorName()}
        onClose={closeEditor}
        onSaved={onSaved}
        onDeleted={onDeleted}
      />
    </PanelFrame>
  );
}

// ─── MCPs ────────────────────────────────────────────────────────────────────

export function McpsSection() {
  const [pickerOpen, setPickerOpen] = createSignal(false);
  const [editorOpen, setEditorOpen] = createSignal(false);
  const [editorName, setEditorName] = createSignal<string | null>(null);
  const [editorFrom, setEditorFrom] = createSignal<string | null>(null);

  const names = () => selectedAgent()?.mcps ?? [];
  const isMissing = (name: string) => !mcps()[name];
  const available = (): PickerItem[] =>
    Object.entries(mcps())
      .filter(([name]) => !names().includes(name))
      .map(([name, config]) => ({
        name,
        // A remote server is known by its endpoint, a stdio one by its command.
        hint: config ? ('url' in config ? config.url : config.command) : undefined,
      }));

  const assign = (name: string) => {
    if (!name || names().includes(name)) return;
    void updateAgentField({ mcps: [...names(), name] });
  };

  const remove = (name: string) => {
    void updateAgentField({ mcps: names().filter((entry) => entry !== name) });
  };

  const rename = (from: string, to: string) => {
    void updateAgentField({ mcps: names().map((entry) => (entry === from ? to : entry)) });
  };

  const openEditor = (name: string | null) => {
    setEditorFrom(name);
    setEditorName(name);
    setEditorOpen(true);
  };

  const closeEditor = () => {
    setEditorOpen(false);
    setEditorName(null);
    setEditorFrom(null);
  };

  const onSaved = (name: string) => {
    const from = editorFrom();
    if (from) {
      if (name !== from) rename(from, name);
    } else {
      assign(name);
    }
    closeEditor();
    setPickerOpen(false);
  };

  const onDeleted = (name: string) => {
    remove(name);
    closeEditor();
    setPickerOpen(false);
  };

  return (
    <PanelFrame type="mcp" title="MCPs" count={names().length} empty={names().length === 0}>
      <ChipRow
        type="mcp"
        names={names()}
        emptyLabel="No MCPs added"
        addLabel="Add"
        isMissing={isMissing}
        onEdit={(name) => openEditor(name)}
        onRemove={remove}
        onAdd={() => setPickerOpen(true)}
      />
      <AssignmentPicker
        open={pickerOpen()}
        type="mcp"
        title="Add MCP"
        items={available()}
        emptyLabel="No MCPs available"
        createLabel="Create new MCP"
        onPick={(name) => {
          assign(name);
          setPickerOpen(false);
        }}
        onCreate={() => openEditor(null)}
        onClose={() => setPickerOpen(false)}
      />
      <McpDialogContent
        open={editorOpen()}
        name={editorName()}
        onClose={closeEditor}
        onSaved={onSaved}
        onDeleted={onDeleted}
      />
    </PanelFrame>
  );
}

// ─── Sub-agents ──────────────────────────────────────────────────────────────

/** True when assigning `id` would let the current agent reach itself. */
function closesCycle(id: string): boolean {
  const start = selectedAgentId();
  if (!start) return false;
  const all = agents();
  const seen = new Set<string>();
  const stack = [id];
  while (stack.length > 0) {
    const current = stack.pop() as string;
    if (current === start) return true;
    if (seen.has(current)) continue;
    seen.add(current);
    const subAgents = all[current]?.subAgents ?? [];
    for (const next of subAgents) stack.push(next);
  }
  return false;
}

export function SubAgentsSection() {
  const [pickerOpen, setPickerOpen] = createSignal(false);

  const names = () => selectedAgent()?.subAgents ?? [];
  const isMissing = (name: string) => !agents()[name];
  const available = (): PickerItem[] =>
    otherAgents()
      .filter((agent) => !names().includes(agent.agentId))
      .filter((agent) => !closesCycle(agent.agentId))
      .map((agent) => ({ name: agent.agentId, hint: agent.agentDescription }));

  const assign = (name: string) => {
    if (!name || names().includes(name)) return;
    void updateAgentField({ subAgents: [...names(), name] });
  };

  const remove = (name: string) => {
    void updateAgentField({ subAgents: names().filter((entry) => entry !== name) });
  };

  /** createNewAgent selects the new agent: come back, then assign it here. */
  const createSubAgent = async () => {
    const origin = selectedAgentId();
    setPickerOpen(false);
    const created = await createNewAgent();
    if (!created) return;
    if (origin) selectAgent(origin);
    const current = selectedAgent()?.subAgents ?? [];
    if (!current.includes(created.agentId)) {
      void updateAgentField({ subAgents: [...current, created.agentId] });
    }
  };

  return (
    <PanelFrame
      type="subagent"
      title="Sub-agents"
      count={names().length}
      empty={names().length === 0}
    >
      <ChipRow
        type="subagent"
        names={names()}
        emptyLabel="No sub-agents added"
        addLabel="Add"
        isMissing={isMissing}
        onEdit={(name) => {
          if (agents()[name]) selectAgent(name);
        }}
        onRemove={remove}
        onAdd={() => setPickerOpen(true)}
      />
      <AssignmentPicker
        open={pickerOpen()}
        type="subagent"
        title="Add sub-agent"
        items={available()}
        emptyLabel="No sub-agents available"
        createLabel="Create new agent"
        onPick={(name) => {
          assign(name);
          setPickerOpen(false);
        }}
        onCreate={() => void createSubAgent()}
        onClose={() => setPickerOpen(false)}
      />
    </PanelFrame>
  );
}