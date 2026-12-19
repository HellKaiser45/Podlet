// ---------------------------------------------------------------------------
// Shell translator (resolution only)
// ---------------------------------------------------------------------------
//
// The only shell-pipeline layer that touches the filesystem. It re-runs
// `analyzeShell` first, so an unvalidated command can never be translated, and
// it never decides policy on its own: it rewrites rooted words, materialises
// date values, expands globs, and recursively translates nested `bash -c`
// bodies, resolving every candidate through the VFS. The only rule it can add
// is `symlink-escape` / `path-escape` when `resolveVirtual` rejects a path.
//
// Words are rewritten right-to-left on the source string so earlier spans stay
// valid. Relative literal words need no rewrite — the runner's real cwd is
// already the chosen directory.

import { analyzeShell, type ShellGuardViolation, type ShellUse } from './shell_guard';
import { splitRooted } from './virtual_paths';
import type { VirtualFileSystem } from './sandbox';

export interface ShellTranslateContext {
  cwd: string;
}

export type ShellTranslateResult =
  | { ok: true; command: string }
  | { ok: false; violation: ShellGuardViolation };

function quote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function violationFromError(err: unknown): ShellGuardViolation {
  const message = err instanceof Error ? err.message : String(err);
  return {
    rule: /symlink/i.test(message) ? 'symlink-escape' : 'path-escape',
    message: `Blocked: ${message}`,
  };
}

class TranslationBlocked extends Error {
  constructor(readonly violation: ShellGuardViolation) {
    super(violation.message);
  }
}

function translateUse(use: ShellUse, vfs: VirtualFileSystem): string | null {
  const prefix = use.prefix ? quote(use.prefix) : '';

  switch (use.kind) {
    case 'rooted': {
      const real = vfs.resolveVirtual(use.candidates[0]!);
      return prefix + quote(real);
    }
    case 'relative': {
      for (const candidate of use.candidates) vfs.resolveVirtual(candidate);
      return null;
    }
    case 'date': {
      const value = use.dateValue ?? '';
      if (splitRooted(value)) {
        const real = vfs.resolveVirtual(value);
        return prefix + quote(real);
      }
      for (const candidate of use.candidates) vfs.resolveVirtual(candidate);
      return prefix + quote(value);
    }
    case 'glob': {
      const quotedMatches: string[] = [];
      const seen = new Set<string>();
      for (const candidate of use.candidates) {
        const slash = candidate.lastIndexOf('/');
        const dirVirtual = slash === -1 ? '' : candidate.slice(0, slash);
        const pattern = slash === -1 ? candidate : candidate.slice(slash + 1);
        if (dirVirtual === '') continue;
        const realDir = vfs.resolveVirtual(dirVirtual);
        const found = [...new Bun.Glob(pattern).scanSync({ cwd: realDir, onlyFiles: false })].sort();
        for (const match of found) {
          const virtual = `${dirVirtual}/${match}`;
          if (seen.has(virtual)) continue;
          seen.add(virtual);
          const real = vfs.resolveVirtual(virtual);
          quotedMatches.push(quote(real));
        }
      }
      if (quotedMatches.length === 0) return null;
      return prefix + quotedMatches.join(' ');
    }
    case 'nested': {
      const inner = translateShell(use.text, { cwd: use.candidates[0]! }, vfs);
      if (!inner.ok) throw new TranslationBlocked(inner.violation);
      return quote(inner.command);
    }
  }
}

export function translateShell(
  text: string,
  context: ShellTranslateContext,
  vfs: VirtualFileSystem,
): ShellTranslateResult {
  const analysis = analyzeShell(text, context);
  if ('violation' in analysis) {
    return { ok: false, violation: analysis.violation };
  }

  try {
    const uses = [...analysis.uses].sort((a, b) => b.start - a.start);
    let command = text;
    for (const use of uses) {
      const replacement = translateUse(use, vfs);
      if (replacement === null) continue;
      command = command.slice(0, use.start) + replacement + command.slice(use.end);
    }
    return { ok: true, command };
  } catch (err) {
    if (err instanceof TranslationBlocked) {
      return { ok: false, violation: err.violation };
    }
    return { ok: false, violation: violationFromError(err) };
  }
}
