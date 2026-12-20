/**
 * QR rendering for pairing URLs. Kept in its own module so both `podlet serve`
 * and scripts/setup.ts can print the same block without duplicating the
 * dynamic import of `qrcode` (a dependency of apps/cli only).
 */

/** QR of `url` as terminal art; null when the encoder is unavailable/fails. */
export async function qrText(url: string): Promise<string | null> {
  try {
    const mod: any = await import('qrcode');
    const QRCode = mod.default ?? mod;
    const out = await QRCode.toString(url, { type: 'terminal', small: true });
    return typeof out === 'string' ? out : null;
  } catch {
    return null;
  }
}

/**
 * The `https` twin of a base URL: the gateway serves TLS on `port + 1` of the
 * same host (see apps/gateway/src/server.ts), so http://host:3000 becomes
 * https://host:3001.
 */
export function httpsUrlFor(baseUrl: string, port: number): string {
  try {
    const url = new URL(baseUrl);
    url.protocol = 'https:';
    url.port = String(port);
    return url.toString().replace(/\/$/, '');
  } catch {
    return baseUrl.replace(/^http:/, 'https:');
  }
}

/**
 * Print the pairing block to `write`: a header, the pairing URL, and (when the
 * encoder is available) its ASCII QR. Returns whether a QR was printed.
 *
 * `header` names the block, so a second (https) block printed right after the
 * first is distinguishable.
 */
export async function printPairingBlock(
  pairingUrlValue: string,
  write: (text: string) => void = (t) => process.stderr.write(t),
  header: string = 'pair this device',
): Promise<boolean> {
  write(`\n[podlet] ${header}:\n${pairingUrlValue}\n`);
  const qr = await qrText(pairingUrlValue);
  if (!qr) return false;
  write(`${qr}\n`);
  return true;
}
