import { describe, test, expect } from 'bun:test';
import { browserCommand, openBrowser } from '../src/open-browser.ts';

describe('browserCommand', () => {
  test('darwin uses open', () => {
    expect(browserCommand('http://localhost:3000', 'darwin')).toEqual(['open', 'http://localhost:3000']);
  });

  test('win32 uses cmd /c start', () => {
    expect(browserCommand('http://localhost:3000', 'win32')).toEqual([
      'cmd',
      '/c',
      'start',
      '""',
      'http://localhost:3000',
    ]);
  });

  test('linux and other platforms use xdg-open', () => {
    expect(browserCommand('http://localhost:3000', 'linux')).toEqual(['xdg-open', 'http://localhost:3000']);
    expect(browserCommand('http://localhost:3000', 'freebsd')).toEqual(['xdg-open', 'http://localhost:3000']);
  });
});

describe('openBrowser', () => {
  test('spawns the platform command detached without blocking', () => {
    const calls: unknown[][] = [];
    let unrefCalled = false;
    const fakeSpawn = ((cmd: string[], opts: unknown) => {
      calls.push([cmd, opts]);
      return { unref: () => { unrefCalled = true; } };
    }) as unknown as typeof Bun.spawn;

    openBrowser('http://localhost:3000', { platform: 'darwin', spawnImpl: fakeSpawn });

    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toEqual(['open', 'http://localhost:3000']);
    expect(calls[0][1]).toMatchObject({ stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
    expect(unrefCalled).toBe(true);
  });

  test('never throws when the spawner fails', () => {
    const failingSpawn = (() => {
      throw new Error('no browser here');
    }) as unknown as typeof Bun.spawn;

    expect(() =>
      openBrowser('http://localhost:3000', { platform: 'linux', spawnImpl: failingSpawn }),
    ).not.toThrow();
  });
});
