import { createResource, createSignal, Show } from "solid-js";
import QRCode from "qrcode";

interface NetworkPayload {
  lanUrls: string[];
  publicUrl: string;
  pairingUrl: string;
  httpsUrl: string | null;
  httpsPairingUrl: string | null;
}

/**
 * The endpoint returns the gateway token, so it is loopback-only. A plain fetch
 * (rather than Eden) keeps this panel independent of the gateway's route types.
 */
async function fetchNetwork(): Promise<NetworkPayload> {
  const res = await fetch("/api/network");
  if (!res.ok) throw new Error(`/api/network -> ${res.status}`);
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

export default function PhonePanel() {
  const [open, setOpen] = createSignal(false);
  const [data] = createResource(open, () => (open() ? fetchNetwork() : undefined));

  return (
    <>
      <button
        type="button"
        class="btn btn-ghost btn-sm gap-1.5 w-full justify-start is-drawer-close:btn-square is-drawer-close:w-10 is-drawer-close:mx-auto"
        title="Use on your phone"
        onClick={() => setOpen(true)}
      >
        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" class="size-4 shrink-0">
          <rect x="7" y="2" width="10" height="20" rx="2" />
          <path stroke-linecap="round" d="M11 18h2" />
        </svg>
        <span class="is-drawer-close:hidden">Use on your phone</span>
      </button>

      <Show when={open()}>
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
              when={data()}
              fallback={
                <Show when={data.error} fallback={<div class="skeleton h-44 w-full" />}>
                  <div class="text-xs text-error">
                    Could not read the network info (this panel only works on the computer
                    running Podlet). {String((data.error as Error)?.message ?? "")}
                  </div>
                </Show>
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

            <p class="mt-1 text-xs opacity-60">
              Phone and computer must be on the same Wi-Fi. If it doesn't connect, the router
              may block device-to-device traffic.
            </p>
          </div>
          <label class="modal-backdrop" onClick={() => setOpen(false)} />
        </div>
      </Show>
    </>
  );
}
