import { createSignal } from "solid-js";

// The chat composer's draft text lives here rather than inside
// userMessageSend.tsx because the voice-input button is a sibling in the same
// input row: it has to insert a transcript into the very textarea the user
// edits and sends, so both components need the same signal.
export const [draftText, setDraftText] = createSignal("");

// Bumped whenever something outside the composer wants the caret back in the
// textarea (the artifact card's ANIMATE menu): the composer owns the element,
// so it asks here instead of reaching for the DOM.
const [focusRequest, setFocusRequest] = createSignal(0);

export { focusRequest };

export function focusComposer() {
  setFocusRequest((n) => n + 1);
}

/** Append `text` to the draft, separated by a space when something is there. */
export function appendToDraft(text: string) {
  const current = draftText();
  if (current.trim() === "") {
    setDraftText(text);
    return;
  }
  setDraftText(`${current.replace(/\s+$/, "")} ${text}`);
}