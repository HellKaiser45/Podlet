/// <reference types="bun" />
import { describe, test, expect, afterEach } from 'bun:test';
import uuidv4 from './uuid';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const originalCryptoDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
const originalCrypto = (globalThis as { crypto?: Crypto }).crypto;

function restoreCrypto() {
  if (originalCryptoDescriptor) {
    try {
      Object.defineProperty(globalThis, 'crypto', originalCryptoDescriptor);
      return;
    } catch {
      // fall through
    }
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).crypto = originalCrypto;
  } catch {
    // ignore
  }
}

function replaceCrypto(value: unknown): boolean {
  if (originalCryptoDescriptor && originalCryptoDescriptor.writable === false && originalCryptoDescriptor.configurable === false) {
    return false;
  }
  try {
    Object.defineProperty(globalThis, 'crypto', {
      value,
      configurable: true,
      writable: true,
    });
    return true;
  } catch {
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (globalThis as any).crypto = value;
      return true;
    } catch {
      return false;
    }
  }
}

describe('uuidv4', () => {
  afterEach(() => {
    restoreCrypto();
  });

  test('returns a canonical RFC 4122 v4 UUID', () => {
    const id = uuidv4();
    expect(typeof id).toBe('string');
    expect(id).toMatch(UUID_V4);
  });

  test('two consecutive calls return different values', () => {
    const a = uuidv4();
    const b = uuidv4();
    expect(a).not.toBe(b);
  });

  test('falls back when crypto.randomUUID is unavailable', () => {
    const realCrypto = (globalThis as { crypto?: Crypto }).crypto;
    const getRandomValues = realCrypto?.getRandomValues?.bind(realCrypto);

    let replaced = false;
    const fakeCrypto: Record<string, unknown> = {};
    if (getRandomValues) {
      fakeCrypto.getRandomValues = getRandomValues;
    }
    // explicitly undefined randomUUID
    fakeCrypto.randomUUID = undefined;

    replaced = replaceCrypto(fakeCrypto);

    if (!replaced) {
      // Could not patch the crypto global in this runtime; skip only this override assertion.
      return;
    }

    try {
      let id = '';
      expect(() => {
        id = uuidv4();
      }).not.toThrow();
      expect(id).toMatch(UUID_V4);
    } finally {
      restoreCrypto();
    }
  });

  test('falls back when crypto.getRandomValues is also unavailable', () => {
    const replaced = replaceCrypto({});
    if (!replaced) return;

    try {
      let id = '';
      expect(() => {
        id = uuidv4();
      }).not.toThrow();
      expect(id).toMatch(UUID_V4);
    } finally {
      restoreCrypto();
    }
  });
});
