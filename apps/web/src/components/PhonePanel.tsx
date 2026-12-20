import { createMemo, createResource, createSignal, Show } from "solid-js";
import { Portal } from "solid-js/web";
import QRCode from "qrcode";

export interface NetworkPayload {
  lanUrls: string[];
  publicUrl: string;
  pairingUrl: string;
  httpsUrl: string | null;
  httpsPairingUrl: string | null;
}

export type PanelState =
  | { kind: "pending" }
  | { kind: "error"; message: string }
  | { kind: "ready"; network: NetworkPayload };

const LOOPBACK_ONLY_MESSAGE =
  "This panel only works in the browser on the machine running Podlet. On another device, use the pairing link printed in the terminal or scan the QR code shown there.";

const GENERIC_ERROR_MESSAGE =
  "Could not read the network info. Open this panel in the browser on the machine running Podlet, or use the pairing link printed in the terminal.";

/**
 * A resource-like snapshot, as exposed by solid's createResource(). Its `value`
 * getter THROWS when the resource is errored, so it must only be read once the
 * state is known to be ready.
 */
export interface PanelResourceLike {
  readonly state: string;
  readonly error: unknown;
  readonly value?: NetworkPayload;
}

export function statusFromError(error: unknown): number | null {
  if (error && typeof error === "object" && "status" in error) {
    const status = (error as { status?: unknown }).status;
    if (typeof status === "number") return status;
  }
  const message =
    error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const match = message.match(/\b([45]\d\d)\b/);
  return match ? Number(match[1]) : null;
}

export function panelErrorMessage(error: unknown): string {
  return statusFromError(error) === 403 ? LOOPBACK_ONLY_MESSAGE : GENERIC_ERROR_MESSAGE;
}

/**
 * Decides which panel body to show without ever reading a throwing value
 * getter: state/error are inspected first, and `value` is only touched when
 * the resource is ready.
 */
export function resolvePanelState(resource: PanelResourceLike): PanelState {
  if (resource.state === "errored") {
    return { kind: "error", message: panelErrorMessage(resource.error) };
  }
  if (resource.state === "pending" || resource.state === "unresolved") {
    return { kind: "pending" };
  }
  const network = resource.value;
  if (!network) return { kind: "pending" };
  return { kind: "ready", network };
}

class NetworkRequestError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`/api/network -> ${status}`);
    this.status = status;
  }
}

/**
 * The endpoint returns the gateway token, so it is loopback-only. A plain fetch
 * (rather than Eden) keeps this panel independent of the gateway's route types.
 */
async function fetchNetwork(): Promise<NetworkPayload> {
  const res = await fetch("/api/network");
  if (!res.ok) throw new NetworkRequestError(res.status);
  return (await res.json()) as NetworkPayload;
}

function QrCode(props: { text: string }) {
  const [svg] = createResource(
    () => props.text,
    (text) => QRCode.toString(text, { type: "svg", margin: 1, width: 220 }),
  );
  return (
    <div class="rounded bg-white p-2 leading-none [&_svg]:block [&_svg]:size-44">
      <Show when={svg()} fallback={<div class="skeleton size-44" />}>
        <div innerHTML={svg()!} />
      </Show>
    </div>
  );
}

function LinkRow(props: { label: string; url: string }) {
  const [copied, setCopied] = createSignal(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(props.url);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard unavailable: the URL is selectable text, so it can be copied
      // by hand.
    }
  };
  return (
    <div class="mb-3">
      <div class="mb-1 flex items-center gap-2">
        <span class="text-[10px] font-bold uppercase tracking-[0.16em] opacity-60">
          {props.label}
        </span>
        <button type="button" class="btn btn-xs btn-ghost" onClick={copy}>
          {copied() ? "Copied" : "Copy"}
        </button>
      </div>
      <code class="block select-all break-all rounded bg-base-300/60 px-2 py-1 text-xs">
        {props.url}
      </code>
    </div>
  );
}

export default function PhonePanel(props: {
  showTooltip: (e: MouseEvent | FocusEvent, text: string) => void;
  hideTooltip: () => void;
}) {
  const [open, setOpen] = createSignal(false);
  const [data] = createResource(open, () => (open() ? fetchNetwork() : undefined));

  // Never call data() here: on an errored resource the read throws, and there
  // is no ErrorBoundary above this component. resolvePanelState only touches
  // state/error until the resource is ready.
  const panel = createMemo(() => resolvePanelState(data));
  const errorMessage = createMemo(() => {
    const state = panel();
    return state.kind === "error" ? state.message : null;
  });
  const network = createMemo(() => {
    const state = panel();
    return state.kind === "ready" ? state.network : null;
  });
  const pending = createMemo(() => panel().kind === "pending");

  return (
    <>
      <li>
        <button
          type="button"
          class="flex items-center gap-2"
          onClick={() => setOpen(true)}
          onMouseEnter={(e) => props.showTooltip(e, "Use on your phone")}
          onMouseLeave={props.hideTooltip}
          onFocusIn={(e) => props.showTooltip(e, "Use on your phone")}
          onFocusOut={props.hideTooltip}
        >
          <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" class="size-4 shrink-0">
            <rect x="7" y="2" width="10" height="20" rx="2" />
            <path stroke-linecap="round" d="M11 18h2" />
          </svg>
          <span class="is-drawer-close:hidden">Use on your phone</span>
        </button>
      </li>

      <Show when={open()}>
        <Portal>
          <div class="modal modal-open" role="dialog">
            <div class="modal-box max-w-md">
              <button
                type="button"
                class="btn btn-sm btn-circle btn-ghost absolute right-2 top-2"
                aria-label="Close"
                onClick={() => setOpen(false)}
              >
                <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" class="size-4">
                  <path stroke-linecap="round" stroke-linejoin="round" d="M6 6l12 12M18 6L6 18" />
                </svg>
              </button>

              <h3 class="mb-3 text-sm font-bold uppercase tracking-widest">Use on your phone</h3>

              <Show
                when={!pending()}
                fallback={<div class="skeleton h-44 w-full" />}
              >
                <Show
                  when={network()}
                  fallback={
                    <div class="flex h-44 w-full items-center justify-center rounded bg-base-300/50 p-3 text-center text-xs opacity-80">
                      {errorMessage()}
                    </div>
                  }
                >
                  {(net) => (
                    <div class="flex flex-col items-center">
                      <Show
                        when={net().httpsPairingUrl}
                        fallback={<QrCode text={net().pairingUrl} />}
                      >
                        {(httpsPairing) => (
                          <>
                            <QrCode text={httpsPairing()} />
                            <p class="mt-3 text-center text-xs opacity-70">
                              Your phone shows a security warning once per device: tap Advanced →
                              Proceed. Chrome asks again about once a week.
                            </p>
                          </>
                        )}
                      </Show>
                      <div class="mt-3 w-full">
                        <Show when={net().httpsPairingUrl}>
                          {(httpsPairing) => (
                            <>
                              <LinkRow label="HTTPS pairing link" url={httpsPairing()} />
                              <LinkRow
                                label="Without HTTPS (chat only — no microphone)"
                                url={net().pairingUrl}
                              />
                            </>
                          )}
                        </Show>
                        <Show when={!net().httpsPairingUrl}>
                          <LinkRow label="Pairing link" url={net().pairingUrl} />
                        </Show>
                        <LinkRow label="LAN address" url={net().publicUrl} />
                      </div>
                    </div>
                  )}
                </Show>
              </Show>

              <p class="mt-1 text-xs opacity-60">
                Phone and computer must be on the same Wi-Fi. If it doesn't connect, the router
                may block device-to-device traffic.
              </p>
            </div>
            <label class="modal-backdrop" onClick={() => setOpen(false)} />
          </div>
        </Portal>
      </Show>
    </>
  );
}
