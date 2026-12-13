import { DialogShell } from './DialogShell';
import { createModelForm, type ModelFormProps } from '../models/ModelForm';

export interface ModelDialogContentProps {
  open: boolean;
  name: string | null;
  onClose: () => void;
  onSaved?: (name: string) => void;
  onDeleted?: (name: string) => void;
}

/** The model form inside a dialog — what the agent page opens. */
export function ModelDialogContent(props: ModelDialogContentProps) {
  const form = createModelForm({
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
  } satisfies ModelFormProps);

  return (
    <DialogShell
      open={props.open}
      onClose={props.onClose}
      title={props.name ?? 'New model'}
      type="model"
      mode={form.mode()}
      footer={form.footer()}
      error={form.error()}
    >
      {form.body()}
    </DialogShell>
  );
}