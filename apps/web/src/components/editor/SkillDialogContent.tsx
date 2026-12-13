import { DialogShell } from './DialogShell';
import { createSkillForm, type SkillFormProps } from '../skills/SkillForm';

export interface SkillDialogContentProps {
  open: boolean;
  name: string | null;
  onClose: () => void;
  onSaved?: (name: string) => void;
  onDeleted?: (name: string) => void;
}

/** The skill form inside a dialog — what the agent page opens. */
export function SkillDialogContent(props: SkillDialogContentProps) {
  const form = createSkillForm({
    get name() {
      return props.name;
    },
    get open() {
      return props.open;
    },
    onSaved: (name) => {
      props.onSaved?.(name);
      props.onClose();
    },
    onDeleted: (name) => {
      props.onDeleted?.(name);
      props.onClose();
    },
    onCancelled: () => props.onClose(),
  } satisfies SkillFormProps);

  return (
    <DialogShell
      open={props.open}
      onClose={props.onClose}
      title={props.name ?? 'New skill'}
      type="skill"
      mode={form.mode()}
      footer={form.footer()}
      error={form.error()}
    >
      {form.body()}
    </DialogShell>
  );
}