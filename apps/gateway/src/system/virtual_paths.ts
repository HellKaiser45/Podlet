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

export const VIRTUAL_ROOTS = ['workspace', 'artifacts', 'skills'] as const;

export type VirtualRoot = (typeof VIRTUAL_ROOTS)[number];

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
