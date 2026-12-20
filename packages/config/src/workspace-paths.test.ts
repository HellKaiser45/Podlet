import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

// scripts/setup.ts is loaded before `bun install` creates node_modules/@podlet/*
// workspace symlinks, so every workspace package imported by bare specifier must
// resolve through the root tsconfig `paths` map (or setup dies at import time).
const root = resolve(import.meta.dir, '../../..');

type TsConfig = {
  compilerOptions?: { paths?: Record<string, string[]> };
};

function readRootTsConfig(): TsConfig {
  const raw = readFileSync(join(root, 'tsconfig.json'), 'utf8');
  // Strip // and /* */ comments so JSONC parses.
  const stripped = raw
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  return JSON.parse(stripped) as TsConfig;
}

function workspacePackages(): { name: string; dir: string }[] {
  const results: { name: string; dir: string }[] = [];
  for (const group of ['packages', 'apps']) {
    const groupDir = join(root, group);
    if (!existsSync(groupDir)) continue;
    for (const entry of readdirSync(groupDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const pkgJson = join(groupDir, entry.name, 'package.json');
      if (!existsSync(pkgJson)) continue;
      const pkg = JSON.parse(readFileSync(pkgJson, 'utf8')) as { name?: string };
      if (pkg.name) results.push({ name: pkg.name, dir: join(groupDir, entry.name) });
    }
  }
  return results;
}

describe('root tsconfig workspace paths', () => {
  const paths = readRootTsConfig().compilerOptions?.paths ?? {};

  test('every workspace package has a root tsconfig paths entry', () => {
    const packages = workspacePackages();
    expect(packages.length).toBeGreaterThan(0);
    const missing = packages.filter((p) => !(p.name in paths)).map((p) => p.name);
    expect(missing).toEqual([]);
  });

  test('every paths target points at an existing source file', () => {
    for (const pkg of workspacePackages()) {
      const targets = paths[pkg.name];
      if (!targets) continue;
      expect(targets.length).toBeGreaterThan(0);
      for (const target of targets) {
        expect(existsSync(resolve(root, target))).toBe(true);
      }
    }
  });

  test('@podlet/config and @podlet/types resolve for the setup script', () => {
    expect(paths['@podlet/config']?.[0]).toBe('./packages/config/src/index.ts');
    expect(paths['@podlet/types']?.[0]).toBe('./packages/types/src/index.ts');
  });
});
