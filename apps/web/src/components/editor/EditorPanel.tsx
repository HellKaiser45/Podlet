import { Show, type JSX } from 'solid-js';
import { TypeIcon, typeColorClass, type ResourceType } from '../ui/icons/resource-icons';

export type EditorMode = 'view' | 'edit' | 'create';

const MODE_LABEL: Record<EditorMode, string> = {
  view: 'View',
  edit: 'Edit',
  create: 'New',
};

export interface EditorPanelProps {
  type: ResourceType;
  title: string;
  mode: EditorMode;
  headerActions?: JSX.Element;
  footer?: JSX.Element;
  error?: string;
  class?: string;
  children?: JSX.Element;
}

/** Label + control. The label is identical in View and Edit so nothing shifts. */
export function Field(props: { label: string; children?: JSX.Element }) {
  return (
    <div>
      <span class="mb-1 block text-[10px] font-bold uppercase tracking-[0.16em] text-base-content/65">
        {props.label}
      </span>
      {props.children}
    </div>
  );
}

/** Label + text that flows with the body scroller. No height cap of its own. */
export function ReadOnlyValue(props: { label: string; value?: string; children?: JSX.Element }) {
  return (
    <div>
      <span class="mb-1 block text-[10px] font-bold uppercase tracking-[0.16em] text-base-content/65">
        {props.label}
      </span>
      <div class="text-[13px] leading-relaxed whitespace-pre-wrap break-words">
        {props.value ?? props.children}
      </div>
    </div>
  );
}

/**
 * One column: `shrink-0` header, the single scroller, `shrink-0` footer as its
 * sibling. Content is never height-capped inside the body (LAYOUT.md §2.1).
 */
export function EditorPanel(props: EditorPanelProps) {
  return (
    <div class={`flex h-full min-h-0 flex-col bg-base-100${props.class ? ` ${props.class}` : ''}`}>
      <div class="flex min-h-14 shrink-0 items-center gap-3 border-b border-base-content/10 px-4">
        <TypeIcon type={props.type} class={`size-5 shrink-0 ${typeColorClass(props.type)}`} />
        <h2 class="truncate text-[13px] font-bold">{props.title}</h2>
        <span class="ml-auto shrink-0 text-[10px] font-bold uppercase tracking-[0.14em] text-base-content/65">
          {MODE_LABEL[props.mode]}
        </span>
        <Show when={props.headerActions}>
          <div class="flex shrink-0 items-center gap-1">{props.headerActions}</div>
        </Show>
      </div>

      <div class="flex-1 min-h-0 overflow-y-auto overscroll-contain p-4 space-y-4">{props.children}</div>

      <Show when={props.footer || props.error}>
        <div class="shrink-0 border-t border-base-content/10 bg-base-100">
          <Show when={props.error}>
            <div class="px-4 pt-2 text-[10px] font-bold uppercase tracking-[0.14em] text-error">
              {props.error}
            </div>
          </Show>
          <div class="flex min-h-14 items-center gap-2 px-4">{props.footer}</div>
        </div>
      </Show>
    </div>
  );
}