import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ModelsManager, { isModelKind } from '../src/system/models';

describe('isModelKind', () => {
  test('accepts the three generator kinds', () => {
    expect(isModelKind('image')).toBe(true);
    expect(isModelKind('video')).toBe(true);
    expect(isModelKind('speech')).toBe(true);
  });

  test('rejects anything else', () => {
    expect(isModelKind('chat')).toBe(false);
    expect(isModelKind('')).toBe(false);
    expect(isModelKind(null)).toBe(false);
    expect(isModelKind(undefined)).toBe(false);
    expect(isModelKind(3)).toBe(false);
    expect(isModelKind({ kind: 'image' })).toBe(false);
  });
});

describe('ModelsManager.init kind sanitising', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'podlet-models-kind-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test('drops an invalid kind and keeps a valid one', async () => {
    await Bun.write(
      join(dir, 'models.json'),
      JSON.stringify({
        bogus: { provider: 'openai', model: 'gpt-4o', kind: 'chat' },
        imager: { provider: 'openai', model: 'gpt-image-1', kind: 'image' },
        plain: { provider: 'openai', model: 'gpt-4o-mini' },
      }),
    );

    const manager = new ModelsManager(dir);
    await manager.init();

    expect(manager.models.bogus).not.toHaveProperty('kind');
    expect(manager.models.imager.kind).toBe('image');
    expect(manager.models.plain).not.toHaveProperty('kind');
  });
});
