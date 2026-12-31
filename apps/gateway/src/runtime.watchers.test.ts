import { describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { guardedDebounce, watchFilesInDir, type CloseableWatcher } from './runtime';

/**
 * These tests use a real directory and real filesystem events: the bug they
 * cover is about inodes, so a mocked fs would prove nothing.
 */

function tempPodletDir(): string {
  return mkdtempSync(join(tmpdir(), 'podlet-watch-'));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, label: string, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(10);
  }
  throw new Error(`${label} did not happen within ${ms}ms`);
}

/** Runs `body` with a watcher on a fresh dir, always closing it afterwards. */
async function withWatch(
  files: readonly string[],
  body: (ctx: { dir: string; fired: () => number }) => Promise<void>,
  options: { rearmMs?: number; before?: (dir: string) => void } = {},
): Promise<void> {
  const dir = tempPodletDir();
  let fired = 0;
  let watcher: CloseableWatcher | undefined;
  try {
    options.before?.(dir);
    watcher = watchFilesInDir(dir, files, () => {
      fired++;
    }, { rearmMs: options.rearmMs });
    await body({ dir, fired: () => fired });
  } finally {
    watcher?.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('config file watcher', () => {
  test('an atomic save (temp file + rename) fires the callback', async () => {
    await withWatch(['mcp.json'], async ({ dir, fired }) => {
      writeFileSync(join(dir, 'mcp.json'), JSON.stringify({ mcpServers: {} }));

      // What vim and most GUI editors do: a new file is written under another
      // name and then renamed over the target, which replaces the inode.
      writeFileSync(join(dir, 'mcp.json.tmp'), JSON.stringify({ mcpServers: { a: 1 } }));
      await sleep(20);
      renameSync(join(dir, 'mcp.json.tmp'), join(dir, 'mcp.json'));

      await waitFor(() => fired() > 0, 'the atomic save to be noticed');
    });
  });

  test('the watch survives the inode swap: a write AFTER an atomic save still fires', async () => {
    // This is the regression. A single-file `fs.watch` follows the old inode,
    // so after the rename above it never fires again for the life of the
    // process and the config stays frozen. A directory watch keeps reporting
    // the entry, so the second save is picked up as well.
    await withWatch(['mcp.json'], async ({ dir, fired }) => {
      writeFileSync(join(dir, 'mcp.json'), '{"mcpServers":{}}');
      writeFileSync(join(dir, 'mcp.json.tmp'), '{"mcpServers":{"a":1}}');
      await sleep(20);
      renameSync(join(dir, 'mcp.json.tmp'), join(dir, 'mcp.json'));

      await waitFor(() => fired() > 0, 'the atomic save to be noticed');
      const afterSwap = fired();

      writeFileSync(join(dir, 'mcp.json'), '{"mcpServers":{"a":2}}');
      await waitFor(() => fired() > afterSwap, 'the write after the swap to be noticed');
    });
  });

  test('a plain in-place write still fires', async () => {
    // A file created AFTER the watch is armed reports no in-place modification
    // on Linux (Bun only sets its inotify modify mask for an entry it already
    // saw), so this case pre-creates the config — which is also how the podlet
    // dir looks in production. Atomic replaces fire either way.
    await withWatch(
      ['mcp.json'],
      async ({ dir, fired }) => {
        const before = fired();
        writeFileSync(join(dir, 'mcp.json'), '{"mcpServers":{"a":1}}');
        await waitFor(() => fired() > before, 'the in-place write to be noticed');

        const afterFirst = fired();
        writeFileSync(join(dir, 'mcp.json'), '{"mcpServers":{"a":2}}');
        await waitFor(() => fired() > afterFirst, 'the second in-place write to be noticed');
      },
      { before: (dir) => writeFileSync(join(dir, 'mcp.json'), '{"mcpServers":{}}') },
    );
  });

  test('unrelated files in the same directory do not fire', async () => {
    await withWatch(['mcp.json', 'models.json'], async ({ dir, fired }) => {
      writeFileSync(join(dir, 'podlet.db'), 'x');
      writeFileSync(join(dir, 'podlet.db-wal'), 'x');
      writeFileSync(join(dir, 'gateway.log'), 'x');
      writeFileSync(join(dir, 'other.json'), '{}');
      writeFileSync(join(dir, 'agents.json'), '{}');
      await sleep(300);

      expect(fired()).toBe(0);
    });
  });

  test('a rename onto a watched name fires, and only for the touched name', async () => {
    await withWatch(['mcp.json'], async ({ dir, fired }) => {
      // `agents.json` is another config file in the same directory: it must not
      // trigger the mcp.json reload.
      writeFileSync(join(dir, 'agents.json.tmp'), '{}');
      await sleep(20);
      renameSync(join(dir, 'agents.json.tmp'), join(dir, 'agents.json'));
      await sleep(300);
      expect(fired()).toBe(0);

      writeFileSync(join(dir, 'mcp.json.tmp'), '{"mcpServers":{}}');
      await sleep(20);
      renameSync(join(dir, 'mcp.json.tmp'), join(dir, 'mcp.json'));
      await waitFor(() => fired() > 0, 'the mcp.json rename to be noticed');
    });
  });

  test('a directory that does not exist yet is re-armed once it appears', async () => {
    const parent = tempPodletDir();
    const dir = join(parent, 'podlet');
    let fired = 0;
    const watcher = watchFilesInDir(dir, ['mcp.json'], () => { fired++; }, { rearmMs: 20 });
    try {
      // The podlet dir does not exist yet: watching it must not throw, and the
      // watch must come back once the directory is created.
      await sleep(60);
      expect(fired).toBe(0);
      mkdirSync(dir, { recursive: true });
      // The re-arm timer has to land on the new directory before the write.
      await sleep(120);
      writeFileSync(join(dir, 'mcp.json'), '{"mcpServers":{}}');
      await waitFor(() => fired > 0, 'the re-armed watch to fire after the directory appeared');
    } finally {
      watcher.close();
      rmSync(parent, { recursive: true, force: true });
    }
  });
});

describe('watcher reload handler', () => {
  test('a rejected reload is logged, never an unhandled rejection', async () => {
    const logged: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      logged.push(args.map((value) => (value instanceof Error ? value.message : String(value))).join(' '));
    };
    try {
      const debounced = guardedDebounce(async () => {
        throw new Error('mcp.json is half written');
      }, 5);
      debounced();
      await waitFor(
        () => logged.some((line) => line.includes('mcp.json is half written')),
        'the failure to be logged',
      );
    } finally {
      console.error = original;
    }
  });

  test('a burst of events collapses into one reload', async () => {
    let reloads = 0;
    const debounced = guardedDebounce(async () => {
      reloads++;
    }, 20);

    for (let i = 0; i < 5; i++) debounced();
    await sleep(80);

    expect(reloads).toBe(1);
  });
});
