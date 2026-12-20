import { createPrivateKey, createPublicKey, X509Certificate } from 'node:crypto';
import { chmod, mkdir } from 'node:fs/promises';
import { hostname as osHostname } from 'node:os';
import { join } from 'node:path';
import selfsigned from 'selfsigned';

export interface TlsMaterial {
  key: string;
  cert: string;
}

/** Validity of a minted cert; matches the 365-day selfsigned v5 default. */
const CERT_DAYS = 365;
const CERT_DAYS_MS = CERT_DAYS * 24 * 60 * 60 * 1000;

const REGENERATED_MESSAGE =
  '[tls] LAN address changed, regenerated self-signed cert — re-accept the warning on your phone once';

/** Case-insensitive, de-duplicated, non-empty list. */
function uniqueNames(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

/** Every DNS name the cert must cover: loopback, this machine, then the caller's. */
function dnsNames(hosts: string[]): string[] {
  let name = '';
  try {
    name = osHostname();
  } catch {
    name = '';
  }
  return uniqueNames(['localhost', name, name ? `${name}.local` : '', ...hosts]);
}

/** Every IP the cert must cover: loopback v4/v6, then the caller's LAN addresses. */
function ipAddresses(ips: string[]): string[] {
  return uniqueNames(['127.0.0.1', '::1', ...ips]);
}

/**
 * Does a parsed cert already cover every name/address in both lists? checkHost/
 * checkIP also enforce the validity window, so an expired cert is not covered.
 */
function coversAll(cert: X509Certificate, hosts: string[], ips: string[]): boolean {
  try {
    for (const host of hosts) {
      if (!cert.checkHost(host)) return false;
    }
    for (const ip of ips) {
      if (!cert.checkIP(ip)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** Does `keyPem` belong to `cert`? Guards against a half-written pair. */
function keyMatchesCert(cert: X509Certificate, keyPem: string): boolean {
  try {
    // A private key cannot be exported as spki directly: derive its public half.
    const fromKey = createPublicKey(createPrivateKey(keyPem)).export({ type: 'spki', format: 'pem' });
    const fromCert = cert.publicKey.export({ type: 'spki', format: 'pem' });
    return fromKey === fromCert;
  } catch {
    return false;
  }
}

/**
 * Read an existing key/cert pair under `dir`. Returns null when either file is
 * missing, the cert does not parse, or the key does not belong to it.
 */
async function readExisting(
  dir: string,
): Promise<{ material: TlsMaterial; cert: X509Certificate } | null> {
  const keyPath = join(dir, 'key.pem');
  const certPath = join(dir, 'cert.pem');
  try {
    const keyFile = Bun.file(keyPath);
    const certFile = Bun.file(certPath);
    if (!(await keyFile.exists()) || !(await certFile.exists())) return null;
    const key = await keyFile.text();
    const cert = await certFile.text();
    if (!key.trim() || !cert.trim()) return null;
    const parsed = new X509Certificate(cert);
    if (!keyMatchesCert(parsed, key)) return null;
    return { material: { key, cert }, cert: parsed };
  } catch {
    return null;
  }
}

/**
 * Load `<podletDir>/tls/{key,cert}.pem` (0600, dir 0700), minting a new
 * self-signed RSA-2048/SHA-256 cert when none exists or when the stored one no
 * longer covers every host/IP the server is reachable on. The latter happens
 * when the LAN address changes, so the phone must re-accept the warning once.
 */
export async function loadOrCreateCert(
  podletDir: string,
  hosts: string[],
  ips: string[],
): Promise<TlsMaterial> {
  const tlsDir = join(podletDir, 'tls');
  const keyPath = join(tlsDir, 'key.pem');
  const certPath = join(tlsDir, 'cert.pem');

  const dns = dnsNames(hosts);
  const ipList = ipAddresses(ips);

  const existing = await readExisting(tlsDir);
  if (existing) {
    if (coversAll(existing.cert, dns, ipList)) return existing.material;
    // A usable pair exists but no longer matches this machine's addresses.
    process.stderr.write(`${REGENERATED_MESSAGE}\n`);
  }

  const notAfter = new Date(Date.now() + CERT_DAYS_MS);
  const pems = await selfsigned.generate(
    [{ name: 'commonName', value: 'localhost' }],
    {
      keySize: 2048,
      algorithm: 'sha256',
      notAfterDate: notAfter,
      extensions: [
        { name: 'basicConstraints', cA: false },
        { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
        { name: 'extKeyUsage', serverAuth: true },
        {
          name: 'subjectAltName',
          altNames: [
            ...dns.map((value) => ({ type: 2 as const, value })),
            ...ipList.map((ip) => ({ type: 7 as const, ip })),
          ],
        },
      ],
    },
  );

  await mkdir(tlsDir, { recursive: true, mode: 0o700 });
  await chmod(tlsDir, 0o700);
  await Bun.write(keyPath, pems.private);
  await chmod(keyPath, 0o600);
  await Bun.write(certPath, pems.cert);
  await chmod(certPath, 0o600);

  return { key: pems.private, cert: pems.cert };
}

/** The SANs of a PEM certificate, for diagnostics and tests. */
export function readCertSans(certPem: string): { dns: string[]; ips: string[] } {
  const dns: string[] = [];
  const ips: string[] = [];
  const raw = new X509Certificate(certPem).subjectAltName ?? '';
  for (const part of raw.split(/,\s*/)) {
    const entry = part.trim();
    if (entry.startsWith('DNS:')) dns.push(entry.slice(4).toLowerCase());
    else if (entry.startsWith('IP Address:')) ips.push(entry.slice('IP Address:'.length));
  }
  return { dns, ips };
}
