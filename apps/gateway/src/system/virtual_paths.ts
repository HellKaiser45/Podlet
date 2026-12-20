// ---------------------------------------------------------------------------
// Virtual path grammar
// ---------------------------------------------------------------------------
//
// ONE path grammar shared by the VFS, the shell guard and the translator.
// Every accepted path is relative and starts with one of three root names:
// workspace, artifacts, skills.
//
// `splitRooted` operates on QUOTE-STRIPPED text (a Word.text or an
// already-unquoted string), never on raw source with quotes.

const VIRTUAL_ROOTS = ['workspace', 'artifacts', 'skills'] as const;

type VirtualRoot = (typeof VIRTUAL_ROOTS)[number];

/**
 * True when any path segment is exactly `..`. Segment-based on purpose: a
 * filename that merely contains two dots (`..hidden`, `a..b.txt`) is legal.
 */
export function hasParentSegment(rel: string): boolean {
  return rel.split(/[\\/]/).some(segment => segment === '..');
}

/**
 * Split quote-stripped text of the form `<root>` or `<root>/<rest>` into its
 * root and remainder. Returns null for anything else. A name that merely
 * shares a prefix (e.g. `artifactss/x`) is NOT a match.
 */
export function splitRooted(text: string): { root: VirtualRoot; rest: string } | null {
  for (const root of VIRTUAL_ROOTS) {
    if (text === root) return { root, rest: '' };
    if (text.startsWith(`${root}/`)) return { root, rest: text.slice(root.length + 1) };
  }
  return null;
}

/**
 * Validate the shell tool's `cwd` argument: a virtual path under `workspace`
 * or `artifacts` (never `skills`), optionally written with a trailing slash.
 */
export function normalizeShellCwd(raw: unknown): { ok: true; cwd: string } | { ok: false; message: string } {
  if (typeof raw !== 'string') {
    return { ok: false, message: 'Blocked: cwd must be a string ("workspace/" or "artifacts/", optionally a subdirectory).' };
  }
  const trimmed = raw.trim();
  const cwd = trimmed.endsWith('/') ? trimmed.slice(0, -1) : trimmed;
  const invalid = (reason: string) => ({
    ok: false as const,
    message: `Blocked: cwd must be "workspace/" or "artifacts/" (optionally a subdirectory) — ${reason}.`,
  });

  if (cwd === '' || cwd === '.') return invalid('received an empty path');
  if (cwd.startsWith('./')) return invalid('relative prefixes like "./" are not allowed');
  if (cwd.startsWith('/') || cwd.startsWith('~')) return invalid('absolute and home paths are not allowed');
  if (/^[A-Za-z]:/.test(cwd) || cwd.includes('\\')) return invalid('Windows paths are not allowed');
  if (/[?*\[]/.test(cwd)) return invalid('glob characters are not allowed');
  if (cwd.includes('$') || cwd.includes('`')) return invalid('expansions are not allowed');
  if (hasParentSegment(cwd)) return invalid('parent traversal (..) is not allowed');
  const rooted = splitRooted(cwd);
  if (rooted === null || rooted.root === 'skills') {
    return invalid('it must start with "workspace/" or "artifacts/"');
  }
  return { ok: true, cwd };
}
