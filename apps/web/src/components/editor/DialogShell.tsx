import { Show, createEffect, onCleanup, type JSX } from 'solid-js';
import { Portal } from 'solid-js/web';
import { EditorPanel, type EditorMode } from './EditorPanel';
import type { ResourceType } from '../ui/icons/resource-icons';

const FOCUSABLE =
  'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

export interface DialogShellProps {
  open: boolean;
  onClose: () => void;
  title: string;
  type: ResourceType;
  mode: EditorMode;
  footer?: JSX.Element;
  error?: string;
  headerActions?: JSX.Element;
  busy?: boolean;
  wide?: boolean;
  children?: JSX.Element;
}

/** Modal frame with the same header/body/footer contract as EditorPanel. */
export function DialogShell(props: DialogShellProps) {
  let box: HTMLDivElement | undefined;
  let previous: HTMLElement | null = null;
  let mountEl: HTMLDivElement | undefined;

  const removeMount = () => {
    mountEl?.remove();
    mountEl = undefined;
  };

  // Portal defaults to document.body, which sits outside the app's [data-theme]
  // wrapper, so dialogs would fall back to daisyUI's default (light) theme.
  const dialogMount = (): HTMLElement => {
    const host = document.querySelector<HTMLElement>('[data-theme]') ?? document.body;
    if (!mountEl || mountEl.parentElement !== host) {
      removeMount();
      mountEl = document.createElement('div');
      const theme = host.getAttribute('data-theme');
      if (theme) mountEl.setAttribute('data-theme', theme);
      host.appendChild(mountEl);
    }
    return mountEl;
  };

  createEffect(() => {
    if (!props.open) removeMount();
  });
  onCleanup(removeMount);

  const focusables = (): HTMLElement[] => (box ? Array.from(box.querySelectorAll<HTMLElement>(FOCUSABLE)) : []);

  createEffect(() => {
    if (props.open) {
      previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      queueMicrotask(() => {
        const list = focusables();
        if (list.length > 0) list[0].focus();
        else box?.focus();
      });
    } else if (previous) {
      previous.focus();
      previous = null;
    }
  });

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      if (!props.busy) {
        e.preventDefault();
        props.onClose();
      }
      return;
    }
    if (e.key !== 'Tab') return;
    const list = focusables();
    if (list.length === 0) {
      e.preventDefault();
      box?.focus();
      return;
    }
    const first = list[0];
    const last = list[list.length - 1];
    const active = document.activeElement;
    if (e.shiftKey) {
      if (active === first || active === box) {
        e.preventDefault();
        last.focus();
      }
    } else if (active === last || active === box) {
      e.preventDefault();
      first.focus();
    }
  };

  return (
    <Show when={props.open}>
      <Portal mount={dialogMount()}>
        <div
          class="fixed inset-0 z-50 flex items-center justify-center bg-base-300/80 p-3"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !props.busy) props.onClose();
          }}
          onKeyDown={onKeyDown}
        >
          <div
            ref={box}
            role="dialog"
            aria-modal="true"
            aria-label={props.title}
            tabindex="-1"
            class={`flex min-h-0 max-h-[85dvh] w-full max-w-full flex-col overflow-hidden rounded-[4px] border border-base-content/15 bg-base-100 focus:outline-none ${
              props.wide ? 'md:max-w-[720px]' : 'md:max-w-[560px]'
            }`}
          >
            <EditorPanel
              class="flex-1 min-h-0"
              type={props.type}
              title={props.title}
              mode={props.mode}
              headerActions={props.headerActions}
              footer={props.footer}
              error={props.error}
            >
              {props.children}
            </EditorPanel>
          </div>
        </div>
      </Portal>
    </Show>
  );
}