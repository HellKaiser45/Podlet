import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

// ---------------------------------------------------------------------------
// Tree policy — the ONE place that decides what the tree shows.
// ---------------------------------------------------------------------------
//
// Three classes:
//   noise  — hidden everywhere (UI and context), but COUNTED in the omitted line
//   heavy  — visible and downloadable in the UI as one synthetic row, one
//            summary line in the context tree
//   normal — listed as usual
//
// gitignore matches are treated as noise for the CONTEXT tree but stay visible
// in the UI (the user may well have committed an `.out/`).

export const NOISE_DIRS = new Set([
  ".git", ".svn", ".hg", "node_modules", ".pnp", ".yarn", ".yarn-cache",
  "__pycache__", ".mypy_cache", ".ruff_cache", ".pytest_cache", ".tox",
  ".venv", "venv", ".idea", ".vscode", ".fleet", ".cache",
  ".turbo", ".gradle", ".mvn",
]);

export const HEAVY_DIRS = new Set([
  "dist", "build", "out", ".out", "target", ".next", ".nuxt",
  ".svelte-kit", "CMakeFiles", "CMakeFiles-*", "x64", "x86",
  "cmake-build-debug", "cmake-build-release",
]);

export const NOISE_EXTS = new Set([".min.js", ".min.css", ".map", ".lock", ".log", ".pyc", ".ds_store"]);

export type EntryClass = "noise" | "heavy" | "normal";

/**
 * `HEAVY_DIRS` holds a few prefix families (`CMakeFiles-*`) alongside plain
 * names; a trailing `*` means "starts with".
 */
export function classifyDir(name: string): EntryClass {
  if (NOISE_DIRS.has(name)) return "noise";
  if (HEAVY_DIRS.has(name)) return "heavy";
  for (const entry of HEAVY_DIRS) {
    if (entry.endsWith("*") && name.startsWith(entry.slice(0, -1))) return "heavy";
  }
  return "normal";
}

export function classifyFile(name: string): EntryClass {
  // A few known noise *suffixes* are multi-dot (`.min.js`), so test the tail
  // rather than the single extname.
  const lower = name.toLowerCase();
  for (const ext of NOISE_EXTS) {
    if (lower.endsWith(ext)) return "noise";
  }
  return "normal";
}

// ---------------------------------------------------------------------------
// .gitignore support
// ---------------------------------------------------------------------------

interface GitPattern {
  re: RegExp;
  dirOnly: boolean;
  negate: boolean;
}

interface GitRuleSet {
  /** Directory the .gitignore lives in, relative to the root. '' = the root. */
  base: string;
  patterns: GitPattern[];
}

/** Escapes everything the glob translator does not handle itself. */
const REGEX_SPECIALS = "\\^$.|+()[]{}";

function translateGlob(glob: string): string {
  let out = "";
  let i = 0;

  while (i < glob.length) {
    const char = glob[i];

    if (char === "*") {
      if (glob[i + 1] === "*") {
        const atSegmentStart = i === 0 || glob[i - 1] === "/";
        let next = i + 2;
        if (atSegmentStart && glob[next] === "/") {
          out += "(?:.*/)?"; // `**/` — zero or more directories
          i = next + 1;
          continue;
        }
        if (atSegmentStart && next === glob.length) {
          out += ".*"; // trailing `**`
          i = next;
          continue;
        }
        out += "[^/]*";
        i = next;
        continue;
      }
      out += "[^/]*";
      i += 1;
      continue;
    }

    if (char === "?") {
      out += "[^/]";
      i += 1;
      continue;
    }

    if (REGEX_SPECIALS.includes(char)) {
      out += "\\" + char;
      i += 1;
      continue;
    }

    out += char;
    i += 1;
  }

  return out;
}

function compilePattern(line: string): GitPattern | null {
  let pattern = line;
  let dirOnly = false;
  let negate = false;

  // A leading `!` makes this a re-include rule.
  if (pattern.startsWith("!")) {
    negate = true;
    pattern = pattern.slice(1);
  }

  if (pattern.endsWith("/")) {
    dirOnly = true;
    pattern = pattern.slice(0, -1);
  }
  if (pattern === "") return null;

  let anchored = false;
  if (pattern.startsWith("/")) {
    anchored = true;
    pattern = pattern.slice(1);
  }
  // A separator in the middle anchors the pattern to the .gitignore's directory.
  if (pattern.includes("/")) anchored = true;

  const body = translateGlob(pattern);
  const re = anchored ? new RegExp(`^${body}$`) : new RegExp(`(?:^|/)${body}$`);
  return { re, dirOnly, negate };
}

function parseGitignoreFile(path: string): GitPattern[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return [];
  }

  const patterns: GitPattern[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const compiled = compilePattern(line);
    if (compiled !== null) patterns.push(compiled);
  }
  return patterns;
}

const rulesCache = new Map<string, GitRuleSet[]>();

/** Depth cap so a pathological tree cannot make rule collection unbounded. */
const GITIGNORE_MAX_DEPTH = 8;

function collectRules(root: string): GitRuleSet[] {
  const sets: GitRuleSet[] = [];

  const walk = (dir: string, rel: string, depth: number): void => {
    if (depth > GITIGNORE_MAX_DEPTH) return;

    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    if (entries.some(entry => entry.isFile() && entry.name === ".gitignore")) {
      const patterns = parseGitignoreFile(join(dir, ".gitignore"));
      if (patterns.length > 0) sets.push({ base: rel, patterns });
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (classifyDir(entry.name) !== "normal") continue;
      const childRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
      walk(join(dir, entry.name), childRel, depth + 1);
    }
  };

  walk(root, "", 0);
  return sets;
}

/**
 * True when `rel` (relative to the real directory `root`) is matched by any
 * .gitignore in or above it. Cached per root; an absent .gitignore is cheap
 * and cached as "no rules".
 */
export function isGitIgnored(root: string, rel: string, isDir = false): boolean {
  let rules = rulesCache.get(root);
  if (rules === undefined) {
    rules = collectRules(root);
    rulesCache.set(root, rules);
  }
  if (rules.length === 0) return false;

  // Rules are applied in order (outer .gitignore first, nested ones after) and
  // the LAST matching rule wins, so a `!pattern` re-includes a path an earlier
  // rule hid.
  let ignored = false;

  for (const set of rules) {
    let relative: string;
    if (set.base === "") {
      relative = rel;
    } else if (rel === set.base) {
      continue; // a .gitignore never ignores its own directory
    } else if (rel.startsWith(set.base + "/")) {
      relative = rel.slice(set.base.length + 1);
    } else {
      continue;
    }

    const segments = relative.split("/");
    const lastIndex = segments.length;

    for (const pattern of set.patterns) {
      let matched = false;
      // Every ancestor directory is tested too: ignoring a directory in git
      // ignores everything inside it.
      for (let i = 1; i <= lastIndex && !matched; i++) {
        const sub = segments.slice(0, i).join("/");
        const subIsDir = i < lastIndex ? true : isDir;
        if (pattern.dirOnly && !subIsDir) continue;
        if (pattern.re.test(sub)) matched = true;
      }
      if (matched) ignored = !pattern.negate;
    }
  }

  return ignored;
}

/** Cheap, deliberately rough token estimate used by the context budget. */
export function approxTokensOf(tree: string): number {
  return Math.ceil(tree.length / 4);
}
