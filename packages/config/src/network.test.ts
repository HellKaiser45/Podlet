import { describe, expect, test } from 'bun:test';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AppConfig } from '@podlet/types';
import { getNetworkInfo, pairingUrl, resolvePublicUrl, loadOrCreateSecrets } from './index';

function configWith(overrides: Partial<AppConfig>): AppConfig {
  return {
    podletDir: '/tmp/.podlet',
    dbName: 'podlet.db',
    dbPath: '/tmp/.podlet/podlet.db',
    llmApiUrl: 'http://localhost:8000',
    port: 3000,
    host: '0.0.0.0',
    pythonPort: 8000,
    webPort: 3002,
    corsOrigin: 'http://localhost:3002',
    approvals: 'auto-all',
    ...overrides,
  };
}

describe('pairingUrl', () => {
  test('appends pair to a plain http base', () => {
    expect(pairingUrl('http://192.168.1.20:3000', 'abc123')).toBe(
      'http://192.168.1.20:3000/?pair=abc123',
    );
  });

  test('strips a trailing slash before appending', () => {
    expect(pairingUrl('http://192.168.1.20:3000/', 'abc123')).toBe(
      'http://192.168.1.20:3000/?pair=abc123',
    );
  });

  test('strips multiple trailing slashes', () => {
    expect(pairingUrl('http://192.168.1.20:3000///', 'abc123')).toBe(
      'http://192.168.1.20:3000/?pair=abc123',
    );
  });

  test('preserves https', () => {
    expect(pairingUrl('https://podlet.example.com:3443', 'abc123')).toBe(
      'https://podlet.example.com:3443/?pair=abc123',
    );
  });

  test('uses & when the base already has a query string', () => {
    expect(pairingUrl('http://192.168.1.20:3000/?foo=1', 'abc123')).toBe(
      'http://192.168.1.20:3000/?foo=1&pair=abc123',
    );
  });

  test('percent-encodes the token', () => {
    expect(pairingUrl('http://192.168.1.20:3000', 'a b/c')).toBe(
      'http://192.168.1.20:3000/?pair=a%20b%2Fc',
    );
  });

  test('output parses as a URL', () => {
    const url = new URL(pairingUrl('https://podlet.example.com:3443/', 'abc123'));
    expect(url.searchParams.get('pair')).toBe('abc123');
  });
});

describe('resolvePublicUrl', () => {
  test('publicUrl wins over LAN and loopback', () => {
    expect(
      resolvePublicUrl(configWith({ publicUrl: 'http://podlet.local:3000', port: 3000 })),
    ).toBe('http://podlet.local:3000');
  });

  test('falls back to the first LAN address when publicUrl is absent', () => {
    // No assertion on a specific IP: only the shape, since CI has no LAN.
    const resolved = resolvePublicUrl(configWith({ port: 4321 }));
    expect(resolved).toMatch(/^https?:\/\/[^\s/]+:4321$/);
    expect(resolved).not.toBe('http://127.0.0.1:4321');
  });

  test('falls back to loopback when publicUrl is set to an empty string', () => {
    const resolved = resolvePublicUrl(configWith({ publicUrl: '', port: 5555 }));
    expect(resolved).toMatch(/^https?:\/\/[^\s/]+:5555$/);
  });

  test('returns a loopback URL when there is no LAN address', () => {
    const resolved = resolvePublicUrl(configWith({ port: 5555 }));
    if (getNetworkInfo(5555).lanUrls.length === 0) {
      expect(resolved).toBe('http://127.0.0.1:5555');
    } else {
      expect(resolved).toBe(getNetworkInfo(5555).lanUrls[0]);
    }
  });
});

describe('getNetworkInfo', () => {
  test('returns the documented shape and never throws', () => {
    const info = getNetworkInfo();
    expect(Array.isArray(info.lanUrls)).toBe(true);
    expect(typeof info.hostname).toBe('string');
    for (const url of info.lanUrls) {
      expect(url).toMatch(/^http:\/\/\d{1,3}(\.\d{1,3}){3}:3000$/);
    }
  });

  test('uses the supplied port and dedupes entries', () => {
    const info = getNetworkInfo(9123);
    expect(Array.isArray(info.lanUrls)).toBe(true);
    expect(new Set(info.lanUrls).size).toBe(info.lanUrls.length);
    for (const url of info.lanUrls) {
      expect(url).toMatch(/:9123$/);
    }
  });
});

describe('loadOrCreateSecrets', () => {
  const HEX48 = /^[0-9a-f]{48}$/;

  async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
    const dir = await mkdtemp(join(tmpdir(), 'podlet-config-secrets-'));
    try {
      await fn(dir);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  test('creates gateway.json with two 48-hex secrets', async () => {
    await withTempDir(async (dir) => {
      const secrets = await loadOrCreateSecrets(dir);
      expect(secrets.token).toMatch(HEX48);
      expect(secrets.coreSecret).toMatch(HEX48);
      expect(secrets.token).not.toBe(secrets.coreSecret);

      const onDisk = JSON.parse(await readFile(join(dir, 'gateway.json'), 'utf8'));
      expect(onDisk.token).toBe(secrets.token);
      expect(onDisk.coreSecret).toBe(secrets.coreSecret);
    });
  });

  test('is idempotent: second call returns the same values without rewriting', async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, 'gateway.json');
      const first = await loadOrCreateSecrets(dir);
      const before = await readFile(path, 'utf8');
      const firstStat = await Bun.file(path).exists();
      expect(firstStat).toBe(true);

      const second = await loadOrCreateSecrets(dir);
      expect(second).toEqual(first);
      expect(await readFile(path, 'utf8')).toBe(before);
    });
  });

  test('preserves existing pid/port/url discovery fields', async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, 'gateway.json');
      await writeFile(
        path,
        JSON.stringify({ pid: 4242, port: 3443, url: 'https://192.168.1.20:3443' }),
      );

      const secrets = await loadOrCreateSecrets(dir);
      const onDisk = JSON.parse(await readFile(path, 'utf8'));
      expect(onDisk.pid).toBe(4242);
      expect(onDisk.port).toBe(3443);
      expect(onDisk.url).toBe('https://192.168.1.20:3443');
      expect(onDisk.token).toBe(secrets.token);
      expect(onDisk.coreSecret).toBe(secrets.coreSecret);
    });
  });

  test('replaces invalid JSON instead of throwing', async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, 'gateway.json');
      await writeFile(path, '{ not valid json ]');

      const secrets = await loadOrCreateSecrets(dir);
      expect(secrets.token).toMatch(HEX48);
      expect(secrets.coreSecret).toMatch(HEX48);

      const onDisk = JSON.parse(await readFile(path, 'utf8'));
      expect(onDisk.token).toBe(secrets.token);
      expect(onDisk.coreSecret).toBe(secrets.coreSecret);
    });
  });
});