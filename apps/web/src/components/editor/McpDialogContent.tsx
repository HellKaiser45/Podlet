import { DialogShell } from './DialogShell';
import { createMcpForm, type McpFormProps } from '../models/McpForm';

export interface McpDialogContentProps {
  open: boolean;
  name: string | null;
  onClose: () => void;
  onSaved?: (name: string) => void;
  onDeleted?: (name: string) => void;
}

/** The MCP form inside a dialog — what the agent page opens. */
export function McpDialogContent(props: McpDialogContentProps) {
  const form = createMcpForm({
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
  } satisfies McpFormProps);

  return (
    <DialogShell
      open={props.open}
      onClose={props.onClose}
      title={props.name ?? 'New MCP'}
      type="mcp"
      mode={form.mode()}
      footer={form.footer()}
      error={form.error()}
    >
      {form.body()}
    </DialogShell>
  );
}