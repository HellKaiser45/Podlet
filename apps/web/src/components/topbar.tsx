import { createSignal, onCleanup, Show } from "solid-js";
import { runId, setState } from "../stores/chat.store";
import { buildResumeCommand } from "../utils/cli";

// How long the button stays in its confirmed state before it reads as normal
// again. Long enough to notice, short enough not to look stuck.
const COPIED_FEEDBACK_MS = 2000;

export default function Topbar() {
  const [copied, setCopied] = createSignal(false);
  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(copyTimer));

  const copyCliCommand = async () => {
    const id = runId();
    if (!id) return;
    const command = buildResumeCommand(id);
    try {
      // Absent on insecure origins and on browsers that withhold the API; the
      // throw is what puts the command in front of the user instead.
      if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(command);
    } catch (err) {
      console.error('[topbar] Copy CLI command failed:', err);
      // The error banner is the app's existing failure surface, and its text is
      // selectable: the user still gets the command they asked to copy.
      setState({ error: `Could not copy the CLI command. Run this instead: ${command}` });
      return;
    }
    setCopied(true);
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => setCopied(false), COPIED_FEEDBACK_MS);
  };

  return (
    <div class="hidden lg:flex navbar bg-base-200 shadow-sm border-b border-neutral/30 justify-between">
      <div class="navbar-start gap-2">
        <span><span class="text-secondary">[</span>CONSOLE<span class="text-secondary">]</span></span>
      </div>
      <div class="navbar-center hidden lg:flex"></div>
      <div class="navbar-end gap-1">
        <Show when={runId()}>
          {(id) => (
            <>
              <button
                type="button"
                class="btn btn-sm btn-ghost gap-1.5"
                aria-label="Copy CLI command to resume this conversation in the terminal"
                title={`Copy "${buildResumeCommand(id())}"`}
                onClick={copyCliCommand}
              >
                <Show
                  when={copied()}
                  fallback={
                    <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.5" stroke="currentColor" class="size-4">
                      <path stroke-linecap="round" stroke-linejoin="round" d="M15.75 17.25v3.375c0 .621-.504 1.125-1.125 1.125h-9.75a1.125 1.125 0 0 1-1.125-1.125V7.875c0-.621.504-1.125 1.125-1.125H6.75a9.06 9.06 0 0 1 1.5.124m7.5 10.376h3.375c.621 0 1.125-.504 1.125-1.125V11.25c0-4.46-3.243-8.161-7.5-8.876a9.06 9.06 0 0 0-1.5-.124H9.375c-.621 0-1.125.504-1.125 1.125v3.5m7.5 10.375H9.375a1.125 1.125 0 0 1-1.125-1.125v-9.25m12 6.625v-1.875a3.375 3.375 0 0 0-3.375-3.375h-1.5a1.125 1.125 0 0 1-1.125-1.125v-1.5a3.375 3.375 0 0 0-3.375-3.375H9.75" />
                    </svg>
                  }
                >
                  <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.5" stroke="currentColor" class="size-4">
                    <path stroke-linecap="round" stroke-linejoin="round" d="m4.5 12.75 6 6 9-13.5" />
                  </svg>
                </Show>
                <span class="text-xs uppercase tracking-wide opacity-70">{copied() ? 'Copied' : 'Copy CLI'}</span>
              </button>
              <label for="my-drawer-2" class="btn btn-sm btn-ghost gap-1.5">
                <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.5" stroke="currentColor" class="size-4">
                  <path stroke-linecap="round" stroke-linejoin="round" d="M3.75 6.75h16.5M3.75 12h16.5m-16.5 5.25h16.5" />
                </svg>
                <span class="text-xs uppercase tracking-wide opacity-70">Files</span>
              </label>
              <span class="sr-only" aria-live="polite">
                {copied() ? 'CLI command copied to clipboard' : ''}
              </span>
            </>
          )}
        </Show>
      </div>
    </div>
  )
}
