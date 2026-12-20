/// <reference types="bun" />
import { describe, test, expect } from 'bun:test';
import { resolvePanelState, panelErrorMessage, statusFromError } from './PhonePanel';
import type { NetworkPayload, PanelResourceLike } from './PhonePanel';

const NETWORK: NetworkPayload = {
  lanUrls: ['http://192.168.1.20:3000'],
  publicUrl: 'http://192.168.1.20:3000',
  pairingUrl: 'http://192.168.1.20:3000/pair/abc',
  httpsUrl: 'https://192.168.1.20:3443',
  httpsPairingUrl: 'https://192.168.1.20:3443/pair/abc',
};

/**
 * Mirrors solid-js@1.9's resource object: reading `value` on an errored (or
 * unresolved) resource THROWS, which is what broke the panel.
 */
function fakeResource(opts: {
  state: 'pending' | 'errored' | 'ready' | 'unresolved';
  error?: unknown;
  value?: NetworkPayload;
}): PanelResourceLike {
  return {
    state: opts.state,
    error: opts.error,
    get value() {
      if (opts.state === 'errored') {
        throw opts.error ?? new Error('resource errored');
      }
      if (opts.state === 'pending' || opts.state === 'unresolved') {
        throw new Error('resource is not settled');
      }
      return opts.value;
    },
  };
}

describe('resolvePanelState', () => {
  test('pending resource -> skeleton state, without touching the throwing value', () => {
    const state = resolvePanelState(fakeResource({ state: 'pending' }));
    expect(state).toEqual({ kind: 'pending' });
  });

  test('errored 403 resource -> human loopback message, never throws', () => {
    const error = new Error('/api/network -> 403');
    const state = resolvePanelState(fakeResource({ state: 'errored', error }));
    expect(state.kind).toBe('error');
    if (state.kind !== 'error') throw new Error('unreachable');
    expect(state.message).toMatch(/only works in the browser on the machine running Podlet/);
    expect(state.message).toMatch(/pairing link printed in the terminal/i);
    expect(state.message).not.toMatch(/403|loopback|forbidden/i);
  });

  test('errored non-403 resource -> generic human message, never throws', () => {
    const state = resolvePanelState(
      fakeResource({ state: 'errored', error: new Error('/api/network -> 500') }),
    );
    expect(state.kind).toBe('error');
    if (state.kind !== 'error') throw new Error('unreachable');
    expect(state.message).toMatch(/Could not read the network info/);
    expect(state.message).not.toMatch(/500/);
  });

  test('ready resource -> QR payload', () => {
    const state = resolvePanelState(fakeResource({ state: 'ready', value: NETWORK }));
    expect(state.kind).toBe('ready');
    if (state.kind !== 'ready') throw new Error('unreachable');
    expect(state.network.httpsPairingUrl).toBe(NETWORK.httpsPairingUrl);
    expect(state.network.pairingUrl).toBe(NETWORK.pairingUrl);
  });

  test('ready resource with no value degrades to pending', () => {
    const state = resolvePanelState({ state: 'ready', error: undefined, value: undefined });
    expect(state).toEqual({ kind: 'pending' });
  });

  test('errored resource whose value getter throws is still handled', () => {
    // The guard must inspect state/error first; reading data() would throw.
    const throwingError = new Error('/api/network -> 403');
    const resource: PanelResourceLike = {
      state: 'errored',
      error: throwingError,
      get value(): NetworkPayload {
        throw throwingError;
      },
    };
    expect(() => resolvePanelState(resource)).not.toThrow();
    expect(resolvePanelState(resource).kind).toBe('error');
  });
});

describe('phone panel error messages', () => {
  test('statusFromError reads a status property when present', () => {
    expect(statusFromError({ status: 403 })).toBe(403);
  });

  test('statusFromError falls back to a status code in the message', () => {
    expect(statusFromError(new Error('/api/network -> 403'))).toBe(403);
  });

  test('panelErrorMessage explains the loopback-only restriction without jargon', () => {
    const message = panelErrorMessage(new Error('/api/network -> 403'));
    expect(message).toMatch(/machine running Podlet/);
    expect(message).not.toMatch(/403|loopback|forbidden/i);
    expect(message.split('.').filter(s => s.trim().length > 0).length).toBeLessThanOrEqual(2);
  });
});
