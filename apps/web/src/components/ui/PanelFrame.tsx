import { For, Show, type JSX } from 'solid-js';
import type { ResourceType } from './icons/resource-types';

interface PanelStyle {
  filled: string;
  empty: string;
  title: string;
  titleEmpty: string;
  bracket: string;
}

/** Static per-type classes — Tailwind cannot build `border-${type}/50` at runtime. */
const PANEL_STYLES: Record<ResourceType, PanelStyle> = {
  model: {
    filled: 'border-primary/50 bg-primary/5',
    empty: 'border-dashed border-primary/35 bg-transparent',
    title: 'text-primary',
    titleEmpty: 'text-primary/60',
    bracket: 'text-primary',
  },
  prompt: {
    filled: 'border-secondary/50 bg-secondary/5',
    empty: 'border-dashed border-secondary/35 bg-transparent',
    title: 'text-secondary',
    titleEmpty: 'text-secondary/60',
    bracket: 'text-secondary',
  },
  skill: {
    filled: 'border-success/50 bg-success/5',
    empty: 'border-dashed border-success/35 bg-transparent',
    title: 'text-success',
    titleEmpty: 'text-success/60',
    bracket: 'text-success',
  },
  mcp: {
    filled: 'border-accent/50 bg-accent/5',
    empty: 'border-dashed border-accent/35 bg-transparent',
    title: 'text-accent',
    titleEmpty: 'text-accent/60',
    bracket: 'text-accent',
  },
  subagent: {
    filled: 'border-neutral bg-neutral/40',
    empty: 'border-dashed border-neutral bg-transparent',
    title: 'text-base-content/60',
    titleEmpty: 'text-base-content/65',
    bracket: 'text-base-content/70',
  },
};

/** 12px arms, L corner 8px outside each panel corner. */
const BRACKETS: Array<{ position: string; d: string }> = [
  { position: '-left-5 -top-5', d: 'M12 0.5H0.5V12' },
  { position: '-right-5 -top-5', d: 'M0 0.5H11.5V12' },
  { position: '-left-5 -bottom-5', d: 'M12 11.5H0.5V0' },
  { position: '-right-5 -bottom-5', d: 'M0 11.5H11.5V0' },
];

export interface PanelFrameProps {
  type: ResourceType;
  title: string;
  count?: number;
  empty?: boolean;
  focused?: boolean;
  actions?: JSX.Element;
  class?: string;
  children?: JSX.Element;
}

/** Section container, filled or empty, with corner brackets only when focused. */
export function PanelFrame(props: PanelFrameProps) {
  const style = () => PANEL_STYLES[props.type];
  return (
    <div
      class={`relative rounded-[4px] border p-3 ${props.empty ? style().empty : style().filled}${
        props.class ? ` ${props.class}` : ''
      }`}
    >
      <div class="mb-2 flex h-4 items-center gap-2">
        <span
          class={`text-[10px] font-bold uppercase tracking-[0.16em] ${
            props.empty ? style().titleEmpty : style().title
          }`}
        >
          {props.title}
        </span>
        <Show when={props.count !== undefined}>
          <span class="text-[10px] uppercase tracking-[0.16em] tabular-nums opacity-70">
            · {props.count} enabled
          </span>
        </Show>
        <Show when={props.actions}>
          <div class="ml-auto flex items-center gap-1">{props.actions}</div>
        </Show>
      </div>
      {props.children}
      <Show when={props.focused}>
        <span class={`pointer-events-none absolute inset-0 ${style().bracket}`} aria-hidden="true">
          <For each={BRACKETS}>
            {(bracket) => (
              <svg
                viewBox="0 0 12 12"
                fill="none"
                stroke="currentColor"
                stroke-width="1"
                class={`absolute size-3 ${bracket.position}`}
              >
                <path d={bracket.d} />
              </svg>
            )}
          </For>
        </span>
      </Show>
    </div>
  );
}