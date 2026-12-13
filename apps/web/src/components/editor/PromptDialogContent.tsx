import { DialogShell } from './DialogShell';
import { createPromptEditor, type PromptEditorProps } from './PromptEditor';
import { selectedAgent, updateAgentField } from '../../stores/agent-builder.store';

export interface PromptDialogContentProps {
  open: boolean;
  name: string | null;
  onClose: () => void;
  assignToAgent?: boolean;
  onSaved?: (name: string) => void;
  onDeleted?: (name: string) => void;
}

/** The system prompt editor inside a dialog — what the agent page opens. */
export function PromptDialogContent(props: PromptDialogContentProps) {
  const editor = createPromptEditor({
    get name() {
      return props.name;
    },
    get open() {
      return props.open;
    },
    onSaved: (name) => {
      if (props.assignToAgent) void updateAgentField({ system_prompt: name });
      props.onSaved?.(name);
      props.onClose();
    },
    onDeleted: (name) => {
      props.onDeleted?.(name);
      props.onClose();
    },
    onCancelled: () => props.onClose(),
  } satisfies PromptEditorProps);

  return (
    <DialogShell
      open={props.open}
      onClose={props.onClose}
      title={props.name ?? 'New system prompt'}
      type="prompt"
      mode={editor.mode()}
      footer={editor.footer()}
      error={editor.error()}
    >
      {editor.body()}
    </DialogShell>
  );
}