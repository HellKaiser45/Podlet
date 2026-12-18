import { For, Show, createSignal, onMount } from 'solid-js';
import { api } from '../utils/api/share.api';
import { asJson, edenErrorText, failureOf } from '../utils/api/http';
import {
  APPROVAL_SETTINGS,
  isApprovalSetting,
  type ApprovalSetting,
} from '../utils/approvals';

function readApprovals(data: unknown): ApprovalSetting['value'] | null {
  const body = asJson(data);
  const features = asJson(body?.features);
  const approvals = features?.approvals;
  return isApprovalSetting(approvals) ? approvals : null;
}

export default function SettingsPage() {
  const [approvals, setApprovals] = createSignal<ApprovalSetting['value']>('auto-all');
  const [saving, setSaving] = createSignal(false);
  const [saved, setSaved] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  onMount(async () => {
    try {
      const result = await api.config.get();
      if (failureOf(result.error)) return;
      const current = readApprovals(result.data);
      if (current) setApprovals(current);
    } catch {
      // Keep the default while loading; nothing to surface on a read failure.
    }
  });

  const changeApprovals = async (value: ApprovalSetting['value']) => {
    const previous = approvals();
    setApprovals(value);
    setSaving(true);
    setSaved(false);
    setError(null);
    try {
      const result = await api.config.patch({ features: { approvals: value } });
      const failure = failureOf(result.error);
      if (failure) {
        setApprovals(previous);
        setError(edenErrorText(failure.value, 'Could not save settings'));
        return;
      }
      setSaved(true);
    } catch {
      setApprovals(previous);
      setError('network error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div class="flex h-full min-h-0 flex-col">
      <h1 class="sr-only">Settings</h1>
      <div class="flex flex-wrap gap-1 border-b border-base-content/10 px-3">
        <span class="inline-flex items-center border-b-2 border-primary px-2 py-1.5 font-mono text-[10px] font-bold uppercase tracking-[0.14em] text-base-content">
          Settings
        </span>
      </div>

      <div class="flex-1 min-h-0 overflow-auto">
        <div class="mx-auto max-w-2xl p-4 sm:p-6">
          <section class="card bg-base-200 border border-base-300 rounded-box">
            <div class="card-body gap-4">
              <div>
                <h2 class="font-mono text-xs font-bold uppercase tracking-[0.14em] text-base-content/70">
                  Approvals
                </h2>
                <p class="mt-1 text-sm text-base-content/70">
                  What happens when an agent wants to change a file or run a command.
                </p>
              </div>

              <div class="flex flex-col gap-3">
                <For each={APPROVAL_SETTINGS}>
                  {(setting) => (
                    <label class="flex items-start gap-3 cursor-pointer">
                      <input
                        type="radio"
                        name="approvals"
                        class="radio radio-primary radio-sm mt-0.5"
                        value={setting.value}
                        checked={approvals() === setting.value}
                        disabled={saving()}
                        onChange={() => void changeApprovals(setting.value)}
                      />
                      <span class="flex flex-col">
                        <span class="text-sm font-bold">{setting.label}</span>
                        <span class="text-xs text-base-content/60">
                          {setting.description}
                        </span>
                      </span>
                    </label>
                  )}
                </For>
              </div>

              <div class="flex items-center gap-2 min-h-5">
                <Show when={saved()}>
                  <span class="text-xs font-semibold text-success" aria-live="polite">
                    Saved
                  </span>
                </Show>
                <Show when={error()}>
                  {(message) => (
                    <span class="text-xs text-error" aria-live="polite">
                      {message()}
                    </span>
                  )}
                </Show>
              </div>

              <p class="text-xs opacity-60">
                This setting controls both the web UI and the CLI;{' '}
                <code class="font-mono">podlet run --approval-mode</code> overrides it
                per run.
              </p>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
