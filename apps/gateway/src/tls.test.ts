import { describe, expect, test, afterAll } from 'bun:test';
import { X509Certificate } from 'node:crypto';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadOrCreateCert, readCertSans, type TlsMaterial } from './tls';

const HOSTS = ['podbox', 'podbox.local'];
const IPS = ['192.168.1.20'];

// Every temp dir lives under the OS temp root; nothing is written elsewhere.
const tempRoots: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'podlet-tls-test-'));
  tempRoots.push(dir);
  return dir;
}

afterAll(async () => {
  for (const dir of tempRoots) {
    await rm(dir, { recursive: true, force: true });
  }
});

/** Capture the one-line regenerate notice written to stderr during `fn`. */
async function captureStderr<T>(fn: () => Promise<T>): Promise<{ result: T; stderr: string }> {
  const original = process.stderr.write.bind(process.stderr);
  let captured = '';
  (process.stderr as any).write = (chunk: any, ...rest: any[]) => {
    captured += typeof chunk === 'string' ? chunk : String(chunk);
    return original(chunk, ...rest);
  };
  try {
    const result = await fn();
    return { result, stderr: captured };
  } finally {
    (process.stderr as any).write = original;
  }
}

describe('loadOrCreateCert — SAN generation', () => {
  test('mints a cert that parses and covers every requested host and IP', async () => {
    const dir = await tempDir();
    const { key, cert } = await loadOrCreateCert(dir, HOSTS, IPS);

    expect(key).toContain('BEGIN PRIVATE KEY');
    expect(cert).toContain('BEGIN CERTIFICATE');

    const parsed = new X509Certificate(cert);
    // checkHost/checkIP validate both the SAN entry and the validity window.
    for (const host of ['localhost', ...HOSTS]) {
      expect(parsed.checkHost(host)).toBe(host);
    }
    for (const ip of ['127.0.0.1', '::1', ...IPS]) {
      expect(parsed.checkIP(ip)).toBe(ip);
    }

    const sans = readCertSans(cert);
    expect(sans.dns).toContain('localhost');
    for (const host of HOSTS) expect(sans.dns).toContain(host.toLowerCase());
    expect(sans.ips).toContain('127.0.0.1');
    expect(sans.ips).toContain('192.168.1.20');
  });

  test('persists key.pem and cert.pem as 0600 in a 0700 tls directory', async () => {
    const dir = await tempDir();
    await loadOrCreateCert(dir, HOSTS, IPS);

    const tlsDir = join(dir, 'tls');
    const dirMode = (await stat(tlsDir)).mode & 0o777;
    expect(dirMode).toBe(0o700);

    for (const name of ['key.pem', 'cert.pem']) {
      const file = join(tlsDir, name);
      expect((await stat(file)).mode & 0o777).toBe(0o600);
    }

    expect(await readFile(join(tlsDir, 'cert.pem'), 'utf8')).toContain('BEGIN CERTIFICATE');
  });
});

describe('loadOrCreateCert — reuse and regeneration', () => {
  test('reuses the stored cert when its SAN already covers the current host/IP list', async () => {
    const dir = await tempDir();
    const first: TlsMaterial = await loadOrCreateCert(dir, HOSTS, IPS);
    const { result: second, stderr } = await captureStderr(() =>
      loadOrCreateCert(dir, HOSTS, IPS),
    );

    expect(second.cert).toBe(first.cert);
    expect(second.key).toBe(first.key);
    expect(stderr).toBe('');
  });

  test('regenerates and logs once when the LAN IP changes', async () => {
    const dir = await tempDir();
    const first = await loadOrCreateCert(dir, HOSTS, IPS);

    const { result: second, stderr } = await captureStderr(() =>
      loadOrCreateCert(dir, HOSTS, ['192.168.1.99']),
    );

    expect(second.cert).not.toBe(first.cert);
    expect(stderr).toBe(
      '[tls] LAN address changed, regenerated self-signed cert — re-accept the warning on your phone once\n',
    );

    const parsed = new X509Certificate(second.cert);
    expect(parsed.checkIP('192.168.1.99')).toBe('192.168.1.99');
    // The old address is gone: the new cert is minted for the new list only.
    expect(parsed.checkIP('192.168.1.20')).toBeUndefined();
    expect(readCertSans(second.cert).ips).not.toContain('192.168.1.20');
  });

  test('regenerates when the stored cert does not parse', async () => {
    const dir = await tempDir();
    await loadOrCreateCert(dir, HOSTS, IPS);
    await Bun.write(join(dir, 'tls', 'cert.pem'), 'not a certificate');

    const { result, stderr } = await captureStderr(() => loadOrCreateCert(dir, HOSTS, IPS));
    expect(result.cert).toContain('BEGIN CERTIFICATE');
    // A corrupt pair is not a "LAN address changed" event, so nothing is logged.
    expect(stderr).toBe('');
    expect(new X509Certificate(result.cert).checkIP('192.168.1.20')).toBe('192.168.1.20');
  });
});
