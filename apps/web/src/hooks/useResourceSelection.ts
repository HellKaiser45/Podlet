import { createSignal } from 'solid-js';

/** Placeholder for the mobile column switch while a new resource is being written. */
export const NEW_KEY = '__new__';

export interface ResourceSelectionOptions {
  /** The currently selected name; `null` when nothing is selected. */
  selected: () => string | null;
  /** Applies a selection (or clears it with `null`). */
  setSelected: (name: string | null) => void;
}

export interface ResourceSelection {
  creating: () => boolean;
  shown: () => boolean;
  columnKey: () => string | null;
  formName: () => string | null;
  select: (name: string | null) => void;
  startNew: () => void;
  setCreating: (value: boolean) => void;
}

/**
 * The list/detail selection machine shared by the resource routes: either a
 * saved entry is selected, or a brand-new one is being created.
 *
 * `selected`/`setSelected` are injected because the routes disagree on where
 * the selection lives — a store signal for models, a local signal for MCPs and
 * skills, the `?p=` search param for prompts.
 */
export function useResourceSelection(opts: ResourceSelectionOptions): ResourceSelection {
  const [creating, setCreating] = createSignal(false);

  const shown = () => creating() || opts.selected() !== null;
  const columnKey = () => (creating() ? NEW_KEY : opts.selected());
  const formName = () => (creating() ? null : opts.selected());

  const select = (name: string | null) => {
    setCreating(false);
    opts.setSelected(name);
  };

  const startNew = () => {
    opts.setSelected(null);
    setCreating(true);
  };

  return { creating, shown, columnKey, formName, select, startNew, setCreating };
}
