import { describe, test, expect, afterEach } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SecretsManager } from './secrets';

const dirs: string[] = [];

async function podletDirWith(env: string | null): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'podlet-secrets-'));
  dirs.push(dir);
  if (env !== null) await writeFile(join(dir, '.env'), env, 'utf8');
  return dir;
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe('SecretsManager.get', () => {
  test('reads unquoted, single-quoted and double-quoted values', async () => {
    const dir = await podletDirWith(
      ['PLAIN=value1', "SINGLE='value2'", 'DOUBLE="value3"', ''].join('\n'),
    );
    const secrets = new SecretsManager(dir);

    expect(await secrets.get('PLAIN')).toBe('value1');
    expect(await secrets.get('SINGLE')).toBe('value2');
    expect(await secrets.get('DOUBLE')).toBe('value3');
  });

  test('list() still reports the same names as set', async () => {
    const dir = await podletDirWith("VENDOR_MCP_TOKEN='tok-123'\n");
    const secrets = new SecretsManager(dir);

    expect(await secrets.list(['VENDOR_MCP_TOKEN', 'MISSING'])).toEqual([
      { name: 'MISSING', set: false },
      { name: 'VENDOR_MCP_TOKEN', set: true },
    ]);
  });

  test('an absent name is null', async () => {
    const dir = await podletDirWith("VENDOR_MCP_TOKEN='tok-123'\n");
    const secrets = new SecretsManager(dir);

    expect(await secrets.get('OTHER_SECRET')).toBeNull();
  });

  test('a missing .env is null', async () => {
    const dir = await podletDirWith(null);
    const secrets = new SecretsManager(dir);

    expect(await secrets.get('VENDOR_MCP_TOKEN')).toBeNull();
  });

  test('an empty assigned value is null', async () => {
    const dir = await podletDirWith("EMPTY=\nQUOTED_EMPTY=''\nSPACES='   '\n");
    const secrets = new SecretsManager(dir);

    expect(await secrets.get('EMPTY')).toBeNull();
    expect(await secrets.get('QUOTED_EMPTY')).toBeNull();
    expect(await secrets.get('SPACES')).toBeNull();
  });

  test('an invalid name is null and never throws', async () => {
    const dir = await podletDirWith("lowercase='x'\n");
    const secrets = new SecretsManager(dir);

    expect(await secrets.get('lowercase')).toBeNull();
    expect(await secrets.get('1BAD')).toBeNull();
    expect(await secrets.get('')).toBeNull();
    expect(await secrets.get('A-B')).toBeNull();
  });
});
