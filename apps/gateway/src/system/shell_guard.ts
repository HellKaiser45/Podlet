// ---------------------------------------------------------------------------
// Shell policy guard (pure, virtual-only)
// ---------------------------------------------------------------------------
//
// THE PRIMARY BOUNDARY FOR SHELL EXECUTION — policy, not resolution.
//
// `analyzeShell` parses a command with `parseShell` and walks the tree with a
// small cwd-set state machine, classifying each word into the ONE path grammar
// shared with the VFS and the translator. It never touches the filesystem and
// imports only `./shell_parse` and `./virtual_paths`.
//
// It is a deny-list of recognisable patterns, so a script, a base64 blob, an
// alias, or a command assembled by string concatenation can still get past it.
// It never returns "safe"; it only returns the first rule it saw violated, or
// the list of path `uses` the translator needs. Best-effort, not a sandbox.

import { parseShell } from './shell_parse';
import type {
  Command,
  Pipeline,
  Script,
  SimpleCommand,
  Word,
  WordPart,
} from './shell_parse';
import { hasParentSegment, splitRooted } from './virtual_paths';

export interface ShellGuardViolation {
  rule: string;
  message: string;
}

interface ShellGuardContext {
  /** Virtual working directory: 'artifacts' or 'workspace' (optionally a subdir). */
  cwd: string;
}

type ShellUseRole = 'read' | 'write' | 'cd';

type ShellUseKind = 'rooted' | 'relative' | 'glob' | 'date' | 'nested';

export interface ShellUse {
  start: number;
  end: number;
  role: ShellUseRole;
  kind: ShellUseKind;
  text: string;
  candidates: string[];
  dateValue?: string;
  /** Unquoted prefix before the path inside a flag word (`--target-dir=`, `-f`). */
  prefix?: string;
}

type ShellAnalysis =
  | { violation: ShellGuardViolation }
  | { script: Script; uses: ShellUse[] };

// ---------------------------------------------------------------------------
// Command sets (one list each)
// ---------------------------------------------------------------------------

const WRAPPERS = new Set(['command', 'exec', 'nohup', 'time', 'nice']);

const DATA_COMMANDS = new Set([
  'echo', 'printf', 'true', 'false', ':', 'export', 'unset', 'alias', 'trap',
  'exit', 'return', 'shift',
]);

const GREP_COMMANDS = new Set(['grep', 'egrep', 'fgrep', 'rg']);
const FILE_COMMANDS = new Set([
  'cat', 'tac', 'head', 'tail', 'less', 'more', 'strings', 'od', 'xxd', 'nl',
  'sort', 'uniq', 'cut', 'diff', 'cmp', 'file', 'ls', 'tree', 'stat', 'du',
  'wc', 'readlink', 'realpath', 'basename', 'dirname', 'md5sum', 'sha1sum',
  'sha256sum', 'source', '.', 'find',
]);
const WRITE_COMMANDS = new Set([
  'touch', 'mkdir', 'rmdir', 'rm', 'truncate', 'mkfifo', 'tee', 'chmod',
  'chown', 'chgrp', 'ln', 'mv', 'cp', 'install', 'rsync', 'scp', 'dd',
]);
const COPY_COMMANDS = new Set(['cp', 'mv', 'ln', 'install', 'rsync', 'scp']);
const CHMOD_COMMANDS = new Set(['chmod', 'chown', 'chgrp']);

const INTERPRETERS = new Set([
  'python', 'python3', 'node', 'bun', 'deno', 'ruby', 'perl', 'php',
  'bash', 'sh', 'zsh', 'dash', 'ksh',
]);
const SH_FAMILY = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);

const PATH_FLAGS = new Set([
  '-o', '-f', '-C', '-d', '-t', '-i', '-O', '--output', '--file', '--directory',
  '--target-dir', '--out-dir', '--prefix',
]);
const OUTPUT_FLAGS = new Set(['-o', '-O', '--output', '--out-dir', '--target-dir']);

const ENV_DUMP_COMMANDS = new Set(['env', 'printenv', 'set', 'declare', 'compgen']);
const PRIVILEGE_COMMANDS = new Set(['sudo', 'su', 'doas', 'pkexec']);
const ISOLATION_COMMANDS = new Set([
  'docker', 'podman', 'nerdctl', 'unshare', 'nsenter', 'chroot', 'mount',
  'umount', 'systemctl', 'service',
]);

const SECRET_VAR = /API_?KEY|_KEY\b|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL/i;
const INTERPRETER_ENV = /os\.environ|os\.getenv|process\.env|Deno\.env|ENV\[/;
const HOME_REFERENCE = /\$\{?HOME\}?|\$\{?USER\}?|%USERPROFILE%|%HOME%/i;

const ALLOWED_DEVICES = new Set(['/dev/null', '/dev/stdout', '/dev/stderr', '/dev/tty']);

// ---------------------------------------------------------------------------
// Violations
// ---------------------------------------------------------------------------

const WRITE_OUTSIDE_MESSAGE =
  'Blocked: writing outside artifacts/ is not permitted. Only artifacts/ is writable.';

const MESSAGES: Record<string, string> = {
  'env-secret':
    'Blocked: provider credentials must not be read from the environment. Use the configured model and tools instead of inspecting API keys.',
  'env-dump':
    'Blocked: dumping the process environment is not permitted — it contains provider API keys. Reference a variable directly (for example $PATH) instead.',
  'env-interpreter':
    'Blocked: reading the process environment from an inline script is not permitted — it contains provider API keys. Do not inspect API keys; use the configured model and tools.',
  privilege:
    'Blocked: privilege escalation is not available here. Commands run as an unprivileged user.',
  'isolation-escape':
    'Blocked: container and namespace tools are not available. Work inside artifacts/.',
  'home-reference':
    'Blocked: home-relative paths (~, $HOME, %USERPROFILE%) are not permitted. Use paths relative to the working directory.',
  'windows-path':
    'Blocked: Windows absolute paths, UNC paths and drive changes are not permitted. Use paths relative to the working directory.',
  'absolute-path':
    'Blocked: absolute paths are not permitted. Use paths relative to the working directory.',
  'parent-traversal':
    'Blocked: parent traversal (..) is not permitted. Paths are relative to the working directory.',
  'dotenv-read':
    "Blocked: reading .env files or process environments is not permitted. If you need configuration values, read the project's own config files under artifacts/.",
  'path-dynamic':
    'Blocked: a path word contains an unsupported expansion. Compute the value in a separate command and write the literal path.',
  'write-outside': WRITE_OUTSIDE_MESSAGE,
  'write-outside-cmd': WRITE_OUTSIDE_MESSAGE,
  'cd-outside':
    'Blocked: changing to that directory is not permitted. Stay within workspace/ or artifacts/, relative to the working directory.',
  'unsupported-syntax':
    'Blocked: the command uses syntax that is not supported. Use simple commands joined with &&, ||, ; or newlines.',
};

class GuardViolationError {
  constructor(readonly violation: ShellGuardViolation) {}
}

function fail(rule: string, message?: string): never {
  throw new GuardViolationError({
    rule,
    message: message ?? MESSAGES[rule] ?? `Blocked: ${rule}.`,
  });
}

// ---------------------------------------------------------------------------
// Small path helpers (pure)
// ---------------------------------------------------------------------------

function basename(token: string): string {
  const trimmed = token.replace(/\/+$/, '');
  const index = trimmed.lastIndexOf('/');
  return index === -1 ? trimmed : trimmed.slice(index + 1);
}

function hasHomeReference(text: string): boolean {
  return text.startsWith('~') || HOME_REFERENCE.test(text);
}

function isWindowsPath(text: string): boolean {
  return (
    /^[A-Za-z]:[\\/]/.test(text)
    || /^[A-Za-z]:$/.test(text)
    || text.startsWith('\\\\')
    || text.startsWith('//')
  );
}

function joinVirtual(cwd: string, rel: string): string {
  let r = rel;
  while (r.startsWith('./')) r = r.slice(2);
  r = r.replace(/\/+$/, '');
  if (r === '' || r === '.') return cwd;
  return `${cwd}/${r}`;
}

function union(a: Set<string>, b: Set<string>): Set<string> {
  const next = new Set(a);
  for (const v of b) next.add(v);
  return next;
}

// ---------------------------------------------------------------------------
// Dynamic / glob / date analysis
// ---------------------------------------------------------------------------

interface PartsInfo {
  value: string;
  hasDate: boolean;
  dynamic: boolean;
  glob: boolean;
  badBrace: boolean;
}

const DATE_SPECIFIERS = ['Y', 'y', 'm', 'd', 'H', 'M', 'S', 'F', 'T', 'j', '%'] as const;
const DATE_SPECS = new Set<string>(DATE_SPECIFIERS);

function isValidDateFormat(format: string): boolean {
  for (let i = 0; i < format.length; i++) {
    const c = format[i]!;
    if (c === '%') {
      const n = format[i + 1];
      if (n === undefined || !DATE_SPECS.has(n)) return false;
      i++;
    } else if (!/[A-Za-z0-9_:+-]/.test(c)) {
      return false;
    }
  }
  return true;
}

// The specifier table: one entry per `%X`, evaluated against the current time in
// UTC or local time.
function dateValues(utc: boolean): Record<typeof DATE_SPECIFIERS[number], string> {
  const d = new Date();
  const pad = (n: number, width = 2): string => String(n).padStart(width, '0');
  const year = utc ? d.getUTCFullYear() : d.getFullYear();
  const month = (utc ? d.getUTCMonth() : d.getMonth()) + 1;
  const day = utc ? d.getUTCDate() : d.getDate();
  const HH = pad(utc ? d.getUTCHours() : d.getHours());
  const MM = pad(utc ? d.getUTCMinutes() : d.getMinutes());
  const SS = pad(utc ? d.getUTCSeconds() : d.getSeconds());
  const yyyy = pad(year, 4);
  const mm = pad(month);
  const dd = pad(day);
  const doy = Math.floor((Date.UTC(year, month - 1, day) - Date.UTC(year, 0, 1)) / 86400000) + 1;
  return {
    Y: yyyy, y: pad(year % 100), m: mm, d: dd, H: HH, M: MM, S: SS,
    F: `${yyyy}-${mm}-${dd}`, T: `${HH}:${MM}:${SS}`, j: pad(doy, 3), '%': '%',
  };
}

function renderDateFormat(format: string, utc: boolean): string {
  const values = dateValues(utc);
  let out = '';
  for (let i = 0; i < format.length; i++) {
    const c = format[i]!;
    if (c === '%') out += values[format[++i]! as typeof DATE_SPECIFIERS[number]];
    else out += c;
  }
  return out;
}

function parseAllowedDate(script: Script): { format: string; utc: boolean } | null {
  if (script.items.length !== 1) return null;
  const item = script.items[0]!;
  if (item.pipeline.commands.length !== 1) return null;
  const cmd = item.pipeline.commands[0]!;
  if (cmd.kind !== 'simple') return null;
  if (cmd.assignments.length > 0 || cmd.redirects.length > 0) return null;
  const words = cmd.words;
  if (words.length < 2) return null;
  if (words[0]!.text !== 'date') return null;

  let format: string | null = null;
  let utc = false;
  for (let i = 1; i < words.length; i++) {
    const w = words[i]!;
    const t = w.text;
    if (t === '-u') { utc = true; continue; }
    if (t.startsWith('+')) {
      if (format !== null) return null;
      if (!w.parts.every(p => p.kind === 'lit')) return null;
      const f = t.slice(1);
      if (!isValidDateFormat(f)) return null;
      format = f;
      continue;
    }
    return null;
  }
  if (format === null) return null;
  return { format, utc };
}

function inspectParts(parts: WordPart[]): PartsInfo {
  let value = '';
  let hasDate = false;
  let dynamic = false;
  let glob = false;
  let badBrace = false;

  for (const part of parts) {
    if (part.kind === 'lit') {
      value += part.text;
      if (!part.quoted) {
        if (part.text.includes('**') || part.text.includes('{') || part.text.includes('}')) {
          badBrace = true;
        }
        if (/[*?\[]/.test(part.text)) glob = true;
      }
    } else if (part.kind === 'subst') {
      const date = parseAllowedDate(part.script);
      if (date !== null) {
        hasDate = true;
        value += renderDateFormat(date.format, date.utc);
      } else {
        dynamic = true;
        value += part.raw;
      }
    } else {
      dynamic = true;
      value += part.raw;
    }
  }

  return { value, hasDate, dynamic, glob, badBrace };
}

interface PathAnalysis {
  kind: ShellUseKind;
  dateValue?: string;
  resolvedText: string;
}

function analyzePathParts(parts: WordPart[], pathText: string): PathAnalysis {
  const info = inspectParts(parts);
  if (info.dynamic || info.badBrace) fail('path-dynamic');
  const kind: ShellUseKind = info.hasDate
    ? 'date'
    : info.glob
      ? 'glob'
      : splitRooted(pathText)
        ? 'rooted'
        : 'relative';
  const resolvedText = info.hasDate ? info.value : pathText;
  return {
    kind,
    resolvedText,
    ...(info.hasDate ? { dateValue: info.value } : {}),
  };
}

function candidatesFor(kind: ShellUseKind, resolvedText: string, state: Set<string>): string[] {
  if (kind === 'nested') return [...state];
  if (splitRooted(resolvedText)) return [resolvedText];
  return [...state].map(cwd => joinVirtual(cwd, resolvedText));
}

// ---------------------------------------------------------------------------
// Word subjects: splitting `--flag=value` and attached `-fVALUE`
// ---------------------------------------------------------------------------

function partText(part: WordPart): string {
  return part.kind === 'lit' ? part.text : part.raw;
}

function sliceParts(parts: WordPart[], startOffset: number): WordPart[] {
  let consumed = 0;
  const out: WordPart[] = [];
  for (const p of parts) {
    const len = partText(p).length;
    if (consumed + len <= startOffset) { consumed += len; continue; }
    const localStart = Math.max(0, startOffset - consumed);
    if (p.kind === 'lit') {
      const t = p.text.slice(localStart);
      if (t.length > 0) {
        out.push({ ...p, text: t, start: p.start + localStart, end: p.end });
      }
    } else {
      out.push(p);
    }
    consumed += len;
  }
  return out;
}

function flagValueSubject(word: Word): { pathText: string; pathParts: WordPart[] } {
  const eq = word.text.indexOf('=');
  return {
    pathText: word.text.slice(eq + 1),
    pathParts: sliceParts(word.parts, eq + 1),
  };
}

function attachedValueSubject(word: Word, prefixLen: number): { pathText: string; pathParts: WordPart[] } {
  return {
    pathText: word.text.slice(prefixLen),
    pathParts: sliceParts(word.parts, prefixLen),
  };
}

// ---------------------------------------------------------------------------
// Whole-command scans (secrets, /proc/environ)
// ---------------------------------------------------------------------------

function scanWordForSecrets(word: Word): void {
  for (const p of word.parts) {
    if (p.kind === 'var') {
      if (SECRET_VAR.test(p.name)) fail('env-secret');
    } else if (p.kind === 'dollar') {
      if (SECRET_VAR.test(p.raw)) fail('env-secret');
    }
  }
  if (word.text.includes('/proc/') && word.text.includes('environ')) fail('dotenv-read');
  for (const p of word.parts) {
    if (p.kind === 'subst') scanScriptForSecrets(p.script);
  }
}

function scanScriptForSecrets(script: Script): void {
  for (const item of script.items) {
    for (const cmd of item.pipeline.commands) {
      if (cmd.kind === 'simple') {
        for (const w of cmd.assignments) scanWordForSecrets(w);
        for (const w of cmd.words) scanWordForSecrets(w);
        for (const r of cmd.redirects) if (r.target) scanWordForSecrets(r.target);
      } else {
        scanScriptForSecrets(cmd.script);
      }
    }
  }
}

function checkNameRules(cmdName: string, argWords: Word[]): void {
  if (ENV_DUMP_COMMANDS.has(cmdName)) fail('env-dump');
  if (cmdName === 'export' && argWords.some(w => w.text === '-p')) fail('env-dump');

  if (!SH_FAMILY.has(cmdName) && INTERPRETERS.has(cmdName)) {
    const inlineFlag = cmdName === 'python' || cmdName === 'python3' ? '-c' : '-e';
    for (let i = 0; i < argWords.length; i++) {
      if (argWords[i]!.text === inlineFlag) {
        const body = argWords[i + 1];
        if (body && INTERPRETER_ENV.test(body.text)) fail('env-interpreter');
      }
    }
  }

  if (PRIVILEGE_COMMANDS.has(cmdName)) fail('privilege');
  if (ISOLATION_COMMANDS.has(cmdName)) fail('isolation-escape');
}

function checkAssignments(assignments: Word[]): void {
  for (const a of assignments) {
    const eq = a.text.indexOf('=');
    if (eq < 0) continue;
    const value = a.text.slice(eq + 1);
    if (hasParentSegment(value)) fail('parent-traversal');
  }
}

// ---------------------------------------------------------------------------
// Path entries
// ---------------------------------------------------------------------------

interface PathEntry {
  word: Word;
  role: ShellUseRole;
  isRedirect: boolean;
  pathText: string;
  pathParts: WordPart[];
}

function addPath(
  entries: Map<Word, PathEntry>,
  word: Word,
  role: ShellUseRole,
  isRedirect = false,
  subject?: { pathText: string; pathParts: WordPart[] },
): void {
  entries.set(word, {
    word,
    role,
    isRedirect,
    pathText: subject?.pathText ?? word.text,
    pathParts: subject?.pathParts ?? word.parts,
  });
}

function redirectRole(op: '>' | '>>' | '>|' | '<' | '<>' | '>&' | '<&' | '&>' | '&>>'): ShellUseRole {
  if (op === '<' || op === '<>' || op === '<&') return 'read';
  return 'write';
}

// ---------------------------------------------------------------------------
// Per-category argument classification
// ---------------------------------------------------------------------------

// One parameterised classifier for grep/sed/awk: a data flag consumes a value
// (`-e VALUE`, `--expr=VALUE` or `-ePAT`; a path only for the file flags), the
// first positional is data, and the rest are paths.
interface DataClassifierConfig {
  /** Flags that consume the next word; only `fileFlags` names a path. */
  valueFlags: Set<string>;
  fileFlags: Set<string>;
  /** Short flags whose attached value is a path (`-fFILE`) / is not (`-ePAT`). */
  attachedFile: Set<string>;
  attachedSkip: Set<string>;
  /** Flags whose next word is skipped without recording (`-v`, `-F`). */
  skipValues: Set<string>;
  pathRole: ShellUseRole | ((args: Word[]) => ShellUseRole);
}

const GREP_CLASSIFIER: DataClassifierConfig = {
  valueFlags: new Set(['-e', '--regexp', '-f', '--file']), fileFlags: new Set(['-f', '--file']),
  attachedFile: new Set(['-f']), attachedSkip: new Set(['-e']), skipValues: new Set(), pathRole: 'read',
};
const SED_CLASSIFIER: DataClassifierConfig = {
  valueFlags: new Set(['-e', '--expression', '-f', '--file']), fileFlags: new Set(['-f', '--file']),
  attachedFile: new Set(['-f']), attachedSkip: new Set(['-e']), skipValues: new Set(),
  pathRole: args => (args.some(w => /^-[^-]*i/.test(w.text)) ? 'write' : 'read'),
};
const AWK_CLASSIFIER: DataClassifierConfig = {
  valueFlags: new Set(['-f', '--file']), fileFlags: new Set(['-f', '--file']),
  attachedFile: new Set(['-f']), attachedSkip: new Set(), skipValues: new Set(['-v', '-F']), pathRole: 'read',
};

function classifyDataArgs(
  config: DataClassifierConfig,
  args: Word[],
  entries: Map<Word, PathEntry>,
): void {
  const pathRole = typeof config.pathRole === 'function' ? config.pathRole(args) : config.pathRole;
  let dataFlagSeen = false;
  let positionalDataUsed = false;
  for (let i = 0; i < args.length; i++) {
    const w = args[i]!;
    const t = w.text;
    // `-e PATTERN`, `-f FILE`: consumes the next word (a path only for -f).
    if (config.valueFlags.has(t)) {
      dataFlagSeen = true;
      const v = args[i + 1];
      if (v) {
        if (config.fileFlags.has(t)) addPath(entries, v, 'read');
        i++;
      }
      continue;
    }
    // `--file=FILE`
    const eq = t.indexOf('=');
    if (t.startsWith('--') && eq > 0 && config.fileFlags.has(t.slice(0, eq))) {
      dataFlagSeen = true;
      addPath(entries, w, 'read', false, flagValueSubject(w));
      continue;
    }
    if (t.startsWith('--') && eq > 0 && config.valueFlags.has(t.slice(0, eq))) {
      dataFlagSeen = true;
      continue;
    }
    // `-fFILE` / `-ePATTERN`
    const two = t.slice(0, 2);
    if (!t.startsWith('--') && t.length > 2 && config.attachedFile.has(two)) {
      dataFlagSeen = true;
      addPath(entries, w, 'read', false, attachedValueSubject(w, 2));
      continue;
    }
    if (!t.startsWith('--') && t.length > 2 && config.attachedSkip.has(two)) {
      dataFlagSeen = true;
      continue;
    }
    if (config.skipValues.has(t)) { i++; continue; }
    if (t.startsWith('-')) continue;
    if (!dataFlagSeen && !positionalDataUsed) { positionalDataUsed = true; continue; }
    addPath(entries, w, pathRole);
  }
}

function classifyFile(cmdName: string, args: Word[], entries: Map<Word, PathEntry>): void {
  if (cmdName === 'find') {
    for (const w of args) {
      if (w.text.startsWith('-')) break;
      addPath(entries, w, 'read');
    }
    return;
  }
  for (let i = 0; i < args.length; i++) {
    const w = args[i]!;
    const t = w.text;
    if (t === '--') continue;
    if (t.startsWith('-')) {
      const eq = t.indexOf('=');
      if (eq > 0) {
        const flag = t.slice(0, eq);
        if (PATH_FLAGS.has(flag)) {
          addPath(entries, w, OUTPUT_FLAGS.has(flag) ? 'write' : 'read', false, flagValueSubject(w));
        }
        continue;
      }
      if (PATH_FLAGS.has(t)) {
        const v = args[i + 1];
        if (v) { addPath(entries, v, OUTPUT_FLAGS.has(t) ? 'write' : 'read'); i++; }
      }
      continue;
    }
    addPath(entries, w, 'read');
  }
}

function classifyWrite(cmdName: string, args: Word[], entries: Map<Word, PathEntry>): void {
  if (cmdName === 'dd') {
    for (const w of args) {
      const t = w.text;
      if (t.startsWith('of=')) addPath(entries, w, 'write', false, flagValueSubject(w));
      else if (t.startsWith('if=')) addPath(entries, w, 'read', false, flagValueSubject(w));
    }
    return;
  }
  const positionals = args.filter(w => !w.text.startsWith('-'));
  if (COPY_COMMANDS.has(cmdName)) {
    positionals.forEach((w, idx) => {
      addPath(entries, w, idx === positionals.length - 1 ? 'write' : 'read');
    });
    return;
  }
  if (CHMOD_COMMANDS.has(cmdName)) {
    positionals.forEach((w, idx) => {
      if (idx > 0) addPath(entries, w, 'write');
    });
    return;
  }
  for (const w of positionals) addPath(entries, w, 'write');
}

function classifyGeneric(args: Word[], entries: Map<Word, PathEntry>): void {
  for (let i = 0; i < args.length; i++) {
    const w = args[i]!;
    const t = w.text;
    if (t === '--') continue;
    if (t.startsWith('-')) {
      const eq = t.indexOf('=');
      if (eq > 0) {
        const flag = t.slice(0, eq);
        if (PATH_FLAGS.has(flag)) {
          addPath(entries, w, OUTPUT_FLAGS.has(flag) ? 'write' : 'read', false, flagValueSubject(w));
          continue;
        }
        const subject = flagValueSubject(w);
        if (splitRooted(subject.pathText)) {
          addPath(entries, w, OUTPUT_FLAGS.has(flag) ? 'write' : 'read', false, subject);
        }
        continue;
      }
      if (PATH_FLAGS.has(t)) {
        const v = args[i + 1];
        if (v) { addPath(entries, v, OUTPUT_FLAGS.has(t) ? 'write' : 'read'); i++; }
      }
      continue;
    }
    if (splitRooted(t)) addPath(entries, w, 'read');
  }
}

// ---------------------------------------------------------------------------
// Command unwrapping
// ---------------------------------------------------------------------------

function unwrapCommand(words: Word[]): { cmdWord?: Word; argWords: Word[] } {
  let i = 0;
  while (i < words.length) {
    const t = words[i]!.text;
    if (t === 'timeout') { i += 2; continue; }
    if (t === 'nice') {
      i++;
      if (words[i]?.text === '-n') i += 2;
      continue;
    }
    if (WRAPPERS.has(t)) { i++; continue; }
    break;
  }
  return { cmdWord: words[i], argWords: words.slice(i + 1) };
}

// ---------------------------------------------------------------------------
// Walker (cwd-set state machine)
// ---------------------------------------------------------------------------

class Walker {
  uses: ShellUse[] = [];

  /**
   * Run a sub-walk whose collected uses are discarded — a nested `bash -c`
   * body is reported as one `nested` use instead of its inner paths.
   */
  private silently<T>(walk: () => T): T {
    const saved = this.uses;
    this.uses = [];
    try {
      return walk();
    } finally {
      this.uses = saved;
    }
  }

  walkScript(script: Script, state: Set<string>, offset: number): Set<string> {
    let current = state;
    for (const item of script.items) {
      const result = this.evalPipeline(item.pipeline, current, offset);
      const op = item.opAfter;
      if (op === '&&') current = result.success;
      else if (op === '||') current = result.fail;
      else current = union(result.success, result.fail);
    }
    return current;
  }

  private evalPipeline(
    pipeline: Pipeline,
    state: Set<string>,
    offset: number,
  ): { success: Set<string>; fail: Set<string> } {
    if (pipeline.commands.length === 1) {
      return this.evalCommand(pipeline.commands[0]!, state, offset);
    }
    for (const cmd of pipeline.commands) {
      this.evalCommand(cmd, new Set(state), offset);
    }
    return { success: new Set(state), fail: new Set(state) };
  }

  private evalCommand(
    cmd: Command,
    state: Set<string>,
    offset: number,
  ): { success: Set<string>; fail: Set<string> } {
    if (cmd.kind === 'subshell') {
      this.walkScript(cmd.script, new Set(state), offset + cmd.bodyStart);
      return { success: state, fail: state };
    }
    return this.evalSimple(cmd, state, offset);
  }

  private evalSimple(
    cmd: SimpleCommand,
    state: Set<string>,
    offset: number,
  ): { success: Set<string>; fail: Set<string> } {
    const { cmdWord, argWords } = unwrapCommand(cmd.words);
    const cmdName = cmdWord ? cmdWord.text : '';

    scanCommandSecrets(cmd);
    checkNameRules(cmdName, argWords);
    checkAssignments(cmd.assignments);
    if (cmdName === 'pushd' || cmdName === 'popd') fail('cd-outside');

    const entries = new Map<Word, PathEntry>();

    for (const r of cmd.redirects) {
      if (!r.target) continue;
      entries.set(r.target, {
        word: r.target,
        role: redirectRole(r.op),
        isRedirect: true,
        pathText: r.target.text,
        pathParts: r.target.parts,
      });
    }
    if (cmdWord && splitRooted(cmdWord.text)) {
      addPath(entries, cmdWord, 'read');
    }

    if (cmdName === 'cd') {
      if (argWords.length === 0) fail('cd-outside');
      if (argWords.length > 1) fail('cd-outside');
      const target = argWords[0]!;
      if (target.text === '-') fail('cd-outside');
      addPath(entries, target, 'cd');
    } else if (cmdName !== '' && !DATA_COMMANDS.has(cmdName)) {
      this.classifyArgs(cmdName, argWords, entries, state, offset);
    }

    let cdSuccess: Set<string> | null = null;
    const nodes: Array<{ start: number; word: Word }> = [];
    for (const a of cmd.assignments) nodes.push({ start: a.start, word: a });
    for (const w of cmd.words) nodes.push({ start: w.start, word: w });
    for (const r of cmd.redirects) {
      if (r.target) nodes.push({ start: r.target.start, word: r.target });
    }
    nodes.sort((a, b) => a.start - b.start);

    for (const node of nodes) {
      const entry = entries.get(node.word);
      if (entry) {
        if (entry.role === 'cd') {
          cdSuccess = this.checkCd(entry, state, offset);
        } else {
          this.checkPath(entry, state, offset);
        }
      }
      this.walkWordSubsts(node.word, state, offset);
    }

    if (cmdName === 'cd' && cdSuccess !== null) {
      return { success: cdSuccess, fail: new Set(state) };
    }
    return { success: state, fail: state };
  }

  private classifyArgs(
    cmdName: string,
    args: Word[],
    entries: Map<Word, PathEntry>,
    state: Set<string>,
    offset: number,
  ): void {
    if (GREP_COMMANDS.has(cmdName)) { classifyDataArgs(GREP_CLASSIFIER, args, entries); return; }
    if (cmdName === 'sed') { classifyDataArgs(SED_CLASSIFIER, args, entries); return; }
    if (cmdName === 'awk') { classifyDataArgs(AWK_CLASSIFIER, args, entries); return; }
    if (INTERPRETERS.has(cmdName)) {
      this.classifyInterpreter(cmdName, args, entries, state, offset);
      return;
    }
    if (FILE_COMMANDS.has(cmdName)) { classifyFile(cmdName, args, entries); return; }
    if (WRITE_COMMANDS.has(cmdName)) { classifyWrite(cmdName, args, entries); return; }
    classifyGeneric(args, entries);
  }

  private classifyInterpreter(
    cmdName: string,
    args: Word[],
    entries: Map<Word, PathEntry>,
    state: Set<string>,
    offset: number,
  ): void {
    const shFamily = SH_FAMILY.has(cmdName);
    const inlineFlag = shFamily ? '-c' : (cmdName === 'python' || cmdName === 'python3' ? '-c' : '-e');

    for (let i = 0; i < args.length; i++) {
      const w = args[i]!;
      const t = w.text;
      if (t === inlineFlag) {
        const body = args[i + 1];
        i++;
        if (!body) continue;
        if (shFamily) {
          if (!body.parts.every(p => p.kind === 'lit')) {
            fail('unsupported-syntax', 'Blocked: script body must be a literal string.');
          }
          const parsed = parseShell(body.text, 'posix');
          if (!parsed.ok) fail('unsupported-syntax', parsed.message);
          this.silently(() => this.walkScript(parsed.script, new Set(state), 0));
          this.uses.push({
            start: body.start + offset,
            end: body.end + offset,
            role: 'read',
            kind: 'nested',
            text: body.text,
            candidates: [...state],
          });
        }
        continue;
      }
      if ((cmdName === 'python' || cmdName === 'python3') && t === '-m') { i++; continue; }
      if (t.startsWith('-')) continue;
      addPath(entries, w, 'read');
    }
  }

  private checkPath(entry: PathEntry, state: Set<string>, offset: number): void {
    const t = entry.pathText;
    if (hasHomeReference(t)) fail('home-reference');
    if (isWindowsPath(t)) fail('windows-path');
    if (t.startsWith('/')) {
      if (ALLOWED_DEVICES.has(t)) return;
      if (entry.isRedirect && entry.role === 'write') fail('write-outside');
      fail('absolute-path');
    }
    if (hasParentSegment(t)) fail('parent-traversal');

    const analysis = analyzePathParts(entry.pathParts, t);

    if (basename(analysis.resolvedText) === '.env') fail('dotenv-read');

    if (entry.role === 'write') {
      const rooted = splitRooted(analysis.resolvedText);
      if (rooted) {
        if (rooted.root !== 'artifacts') {
          fail(entry.isRedirect ? 'write-outside' : 'write-outside-cmd');
        }
      } else {
        const allUnderArtifacts = [...state].every(
          cwd => cwd === 'artifacts' || cwd.startsWith('artifacts/'),
        );
        if (!allUnderArtifacts) {
          fail(entry.isRedirect ? 'write-outside' : 'write-outside-cmd');
        }
      }
    }

    this.uses.push(this.buildUse(entry, analysis, state, offset));
  }

  private checkCd(entry: PathEntry, state: Set<string>, offset: number): Set<string> {
    const t = entry.pathText;
    if (hasParentSegment(t)) fail('parent-traversal');
    if (hasHomeReference(t)) fail('home-reference');
    if (isWindowsPath(t)) fail('cd-outside');
    if (t.startsWith('/')) fail('cd-outside');

    const info = inspectParts(entry.pathParts);
    if (info.dynamic || info.glob || info.badBrace || info.hasDate) fail('cd-outside');

    const analysis = analyzePathParts(entry.pathParts, t);
    const rooted = splitRooted(t);
    if (rooted && rooted.root === 'skills') fail('cd-outside');

    this.uses.push(this.buildUse(entry, analysis, state, offset));

    const next = new Set<string>();
    if (rooted) {
      next.add(t.replace(/\/+$/, ''));
    } else {
      for (const cwd of state) next.add(joinVirtual(cwd, t));
    }
    return next;
  }

  private buildUse(
    entry: PathEntry,
    analysis: PathAnalysis,
    state: Set<string>,
    offset: number,
  ): ShellUse {
    const use: ShellUse = {
      start: entry.word.start + offset,
      end: entry.word.end + offset,
      role: entry.role,
      kind: analysis.kind,
      text: entry.pathText,
      candidates: candidatesFor(analysis.kind, analysis.resolvedText, state),
    };
    if (analysis.dateValue !== undefined) use.dateValue = analysis.dateValue;
    if (entry.role !== 'cd' && entry.word.text.length > entry.pathText.length) {
      const prefix = entry.word.text.slice(0, entry.word.text.length - entry.pathText.length);
      if (prefix !== '') use.prefix = prefix;
    }
    return use;
  }

  private walkWordSubsts(word: Word, state: Set<string>, offset: number): void {
    for (const part of word.parts) {
      if (part.kind !== 'subst') continue;
      const delim = part.raw.startsWith('`') ? 1 : 2;
      const bodyOffset = offset + part.start + delim;
      this.walkScript(part.script, new Set(state), bodyOffset);
    }
  }
}

function scanCommandSecrets(cmd: SimpleCommand): void {
  for (const w of cmd.assignments) scanWordForSecrets(w);
  for (const w of cmd.words) scanWordForSecrets(w);
  for (const r of cmd.redirects) if (r.target) scanWordForSecrets(r.target);
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export function analyzeShell(text: string, context: ShellGuardContext): ShellAnalysis {
  const parsed = parseShell(text, 'bun');
  if (!parsed.ok) {
    return { violation: { rule: 'unsupported-syntax', message: parsed.message } };
  }

  const walker = new Walker();
  try {
    walker.walkScript(parsed.script, new Set([context.cwd]), 0);
  } catch (err) {
    if (err instanceof GuardViolationError) {
      return { violation: err.violation };
    }
    throw err;
  }
  return { script: parsed.script, uses: walker.uses };
}
