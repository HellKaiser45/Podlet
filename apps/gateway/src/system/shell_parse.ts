// ---------------------------------------------------------------------------
// Shell parser (pure, fail-closed)
// ---------------------------------------------------------------------------
//
// One scanner for the shell-guard pipeline: it turns a command string into a
// Script tree with source spans. It never touches the filesystem, spawns
// anything, or imports anything. Anything it does not understand fails closed
// with `{ ok: false, rule: 'unsupported-syntax', message }`.
//
// Spans are offsets into the text passed to `parseShell`. For every Word and
// Redirect, `raw === text.slice(start, end)`. Nested Scripts (from `$( )`,
// backticks and `( … )`) are parsed from their own body substring, so their
// spans are relative to that body.

export type Dialect = 'bun' | 'posix';

export type ParseResult =
  | { ok: true; script: Script }
  | { ok: false; rule: 'unsupported-syntax'; message: string };

export interface Script {
  items: ListItem[];
}

export interface ListItem {
  pipeline: Pipeline;
  opAfter: ';' | '\n' | '&&' | '||' | null;
}

export interface Pipeline {
  commands: Command[];
}

export type Command = SimpleCommand | SubshellCommand;

export interface SimpleCommand {
  kind: 'simple';
  assignments: Word[];
  words: Word[];
  redirects: Redirect[];
}

export interface SubshellCommand {
  kind: 'subshell';
  script: Script;
  bodyStart: number;
}

export interface Word {
  start: number;
  end: number;
  raw: string;
  parts: WordPart[];
  text: string;
}

export type WordPart =
  | { kind: 'lit'; text: string; quoted: boolean; start: number; end: number }
  | { kind: 'var'; name: string; braced: boolean; raw: string; start: number; end: number }
  | { kind: 'subst'; raw: string; script: Script; dialect: Dialect; start: number; end: number }
  | { kind: 'arith'; raw: string; start: number; end: number }
  | { kind: 'dollar'; raw: string; start: number; end: number };

export interface Redirect {
  start: number;
  end: number;
  raw: string;
  fd: number | null;
  op: '>' | '>>' | '>|' | '<' | '<>' | '>&' | '<&' | '&>' | '&>>';
  target: Word | null;
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

class ParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ParseError';
  }
}

function blocked(message: string): ParseError {
  return new ParseError(message.startsWith('Blocked: ') ? message : `Blocked: ${message}`);
}

function isSpace(c: string): boolean {
  return c === ' ' || c === '\t' || c === '\r';
}

function isDigit(c: string): boolean {
  return c >= '0' && c <= '9';
}

function isWordDelimiter(c: string): boolean {
  return (
    c === ' ' || c === '\t' || c === '\r' || c === '\n'
    || c === ';' || c === '|' || c === '&' || c === '<' || c === '>'
    || c === '(' || c === ')'
  );
}

// Bracket scanners used to locate the end of a nested construct without
// interpreting its body. They all return the index just AFTER the closing
// delimiter, or -1 when unterminated. `skipParen` returns the index OF the
// matching ')' (callers slice between the parens).

function skipSingle(text: string, i: number): number {
  let j = i + 1;
  while (j < text.length) {
    if (text[j] === "'") return j + 1;
    j++;
  }
  return -1;
}

function skipBacktick(text: string, i: number): number {
  let j = i + 1;
  while (j < text.length) {
    const c = text[j]!;
    if (c === '\\') { j += 2; continue; }
    if (c === '`') return j + 1;
    j++;
  }
  return -1;
}

function skipDouble(text: string, i: number): number {
  let j = i + 1;
  while (j < text.length) {
    const c = text[j]!;
    if (c === '\\') { j += 2; continue; }
    if (c === '"') return j + 1;
    if (c === '`') {
      const e = skipBacktick(text, j);
      if (e < 0) return -1;
      j = e;
      continue;
    }
    if (c === '$' && text[j + 1] === '(') {
      const e = skipParen(text, j + 1);
      if (e < 0) return -1;
      j = e + 1;
      continue;
    }
    j++;
  }
  return -1;
}

function skipParen(text: string, i: number): number {
  let j = i + 1;
  while (j < text.length) {
    const c = text[j]!;
    if (c === '\\') { j += 2; continue; }
    if (c === "'") {
      const e = skipSingle(text, j);
      if (e < 0) return -1;
      j = e;
      continue;
    }
    if (c === '"') {
      const e = skipDouble(text, j);
      if (e < 0) return -1;
      j = e;
      continue;
    }
    if (c === '`') {
      const e = skipBacktick(text, j);
      if (e < 0) return -1;
      j = e;
      continue;
    }
    if (c === '#' && (j === 0 || /[\s;|&(]/.test(text[j - 1]!))) {
      while (j < text.length && text[j] !== '\n') j++;
      continue;
    }
    if (c === '$' && text[j + 1] === '(') {
      const e = skipParen(text, j + 1);
      if (e < 0) return -1;
      j = e + 1;
      continue;
    }
    if (c === '(') {
      const e = skipParen(text, j);
      if (e < 0) return -1;
      j = e + 1;
      continue;
    }
    if (c === ')') return j;
    j++;
  }
  return -1;
}

const KEYWORDS = new Set([
  'if', 'then', 'elif', 'else', 'fi', 'for', 'while', 'until', 'do', 'done',
  'case', 'esac', 'select', 'function', 'coproc', 'in',
]);

function checkKeywordWord(word: Word): void {
  const t = word.text;
  if (KEYWORDS.has(t)) {
    if (t === 'function') {
      throw blocked('function definitions are not supported; run commands directly.');
    }
    throw blocked(`shell keyword '${t}' is not supported; run commands directly with '&&' and '||'.`);
  }
  if (t === '{' || t === '}') {
    throw blocked("brace groups ('{ ... }') are not supported; run commands directly.");
  }
  if (t === '[[') {
    throw blocked("'[[ ... ]]' is not supported; use the '[' or 'test' command instead.");
  }
  if (t === '!') {
    throw blocked("'!' (negation) is not supported; use an explicit command.");
  }
}

function isAssignmentWord(word: Word): boolean {
  const first = word.parts[0];
  if (first === undefined) return false;
  if (first.kind !== 'lit' || first.quoted) return false;
  if (!/^[A-Za-z_][A-Za-z0-9_]*=/.test(first.text)) return false;
  return first.text.indexOf('=') > 0;
}

// ---------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------

class Parser {
  private i = 0;

  constructor(private readonly text: string, private readonly dialect: Dialect) {}

  private eof(): boolean {
    return this.i >= this.text.length;
  }

  private peek(offset = 0): string | undefined {
    return this.text[this.i + offset];
  }

  private skipInlineSpaces(): void {
    for (;;) {
      const c = this.text[this.i];
      if (c === undefined) return;
      if (c !== undefined && isSpace(c)) { this.i++; continue; }
      if (c === '\\' && this.text[this.i + 1] === '\n') { this.i += 2; continue; }
      return;
    }
  }

  private skipSeparators(): void {
    for (;;) {
      const c = this.text[this.i];
      if (c === undefined) return;
      if (isSpace(c) || c === '\n' || c === ';') { this.i++; continue; }
      if (c === '\\' && this.text[this.i + 1] === '\n') { this.i += 2; continue; }
      if (c === '#') {
        while (this.i < this.text.length && this.text[this.i] !== '\n') this.i++;
        continue;
      }
      return;
    }
  }

  parseScript(): Script {
    const items: ListItem[] = [];
    let pendingOp: ';' | '\n' | '&&' | '||' | null = null;

    for (;;) {
      this.skipSeparators();
      if (this.eof()) {
        if (pendingOp === '&&' || pendingOp === '||') {
          throw blocked(`missing command after '${pendingOp}'.`);
        }
        break;
      }
      if (this.peek() === ')') {
        throw blocked("stray ')' without a matching '('.");
      }
      const pipeline = this.parsePipeline();
      this.skipInlineSpaces();
      const opAfter = this.readOperator();
      items.push({ pipeline, opAfter });
      if (opAfter === null) break;
      pendingOp = opAfter;
    }

    return { items };
  }

  private readOperator(): ';' | '\n' | '&&' | '||' | null {
    const c = this.peek();
    if (c === undefined) return null;
    if (c === '\n') { this.i++; return '\n'; }
    if (c === ';') {
      if (this.peek(1) === ';') {
        throw blocked("';;' (case terminator) is not supported; use sequential commands.");
      }
      this.i++;
      return ';';
    }
    if (c === '&') {
      if (this.peek(1) === '&') { this.i += 2; return '&&'; }
      throw blocked("background '&' is not supported; run commands sequentially with ';' or '&&'.");
    }
    if (c === '|') {
      if (this.peek(1) === '|') { this.i += 2; return '||'; }
      if (this.peek(1) === '&') {
        throw blocked("'|&' is not supported; use '2>&1 |' instead.");
      }
      throw blocked("unexpected '|'.");
    }
    if (c === ')') {
      throw blocked("stray ')' without a matching '('.");
    }
    throw blocked(`unexpected character '${c}'.`);
  }

  private parsePipeline(): Pipeline {
    const commands: Command[] = [this.parseCommand()];
    for (;;) {
      this.skipInlineSpaces();
      if (this.peek() === '|') {
        if (this.peek(1) === '|') break;
        if (this.peek(1) === '&') {
          throw blocked("'|&' is not supported; use '2>&1 |' instead.");
        }
        this.i++;
        commands.push(this.parseCommand());
        continue;
      }
      break;
    }
    return { commands };
  }

  private parseCommand(): Command {
    this.skipInlineSpaces();
    if (this.peek() === '(') {
      const openIndex = this.i;
      const close = skipParen(this.text, this.i);
      if (close < 0) throw blocked("unterminated subshell '('.");
      const body = this.text.slice(this.i + 1, close);
      const script = parseScriptText(body, this.dialect);
      this.i = close + 1;
      return { kind: 'subshell', script, bodyStart: openIndex + 1 };
    }
    return this.parseSimpleCommand();
  }

  private parseSimpleCommand(): SimpleCommand {
    const assignments: Word[] = [];
    const words: Word[] = [];
    const redirects: Redirect[] = [];
    let seenCommandWord = false;

    for (;;) {
      this.skipInlineSpaces();
      const c = this.peek();
      if (c === undefined) break;
      if (c === '\n' || c === ';' || c === '|' || c === ')') break;
      if (c === '(') {
        throw blocked("unexpected '('; function definitions and grouping are not supported.");
      }
      if (c === '&') {
        if (this.peek(1) === '>') { redirects.push(this.parseRedirect()); continue; }
        break;
      }
      if (c === '<' || c === '>') {
        redirects.push(this.parseRedirect());
        continue;
      }
      if (isDigit(c)) {
        let j = this.i;
        while (j < this.text.length && isDigit(this.text[j]!)) j++;
        const after = this.text[j];
        if (after === '>' || after === '<') {
          redirects.push(this.parseRedirect());
          continue;
        }
      }
      if (c === '#') {
        while (this.i < this.text.length && this.text[this.i] !== '\n') this.i++;
        break;
      }

      const word = this.parseWord();
      if (word.end === word.start) {
        throw blocked(`unexpected character '${c}'.`);
      }
      if (this.peek() === '(') {
        throw blocked('function definitions are not supported; run commands directly.');
      }
      if (!seenCommandWord && isAssignmentWord(word)) {
        assignments.push(word);
        continue;
      }
      if (!seenCommandWord) {
        seenCommandWord = true;
        checkKeywordWord(word);
      }
      words.push(word);
    }

    if (assignments.length === 0 && words.length === 0 && redirects.length === 0) {
      throw blocked('missing command.');
    }
    return { kind: 'simple', assignments, words, redirects };
  }

  private looksLikeAllDigitsToken(): boolean {
    let j = this.i;
    while (j < this.text.length && isDigit(this.text[j]!)) j++;
    if (j === this.i) return false;
    const after = this.text[j];
    if (after === undefined) return true;
    return (
      after === ' ' || after === '\t' || after === '\r' || after === '\n'
      || after === ';' || after === '|' || after === '&'
      || after === '<' || after === '>' || after === ')' || after === '('
    );
  }

  private parseRedirect(): Redirect {
    const start = this.i;
    let fd: number | null = null;
    let op: Redirect['op'];

    const c = this.peek()!;
    if (c === '&') {
      if (this.peek(1) !== '>') throw blocked("unexpected '&'.");
      this.i += 2;
      if (this.peek() === '>') { this.i++; op = '&>>'; } else { op = '&>'; }
    } else {
      if (isDigit(c)) {
        let j = this.i;
        while (j < this.text.length && isDigit(this.text[j]!)) j++;
        fd = parseInt(this.text.slice(this.i, j), 10);
        this.i = j;
      }
      const d = this.peek();
      if (d === '>') {
        const n = this.peek(1);
        if (n === '(') {
          throw blocked("process substitution '>(' is not supported; write to a temporary file under artifacts/.");
        }
        if (n === '>') { this.i += 2; op = '>>'; }
        else if (n === '|') { this.i += 2; op = '>|'; }
        else if (n === '&') { this.i += 2; op = '>&'; }
        else { this.i += 1; op = '>'; }
      } else if (d === '<') {
        const n = this.peek(1);
        if (n === '(') {
          throw blocked("process substitution '<(' is not supported; write to a temporary file under artifacts/.");
        }
        if (n === '<') {
          const m = this.peek(2);
          if (m === '<') {
            throw blocked("here-strings ('<<<') are not supported; use echo with a pipe or a file.");
          }
          if (m === '-') {
            throw blocked("heredocs ('<<-') are not supported; write the file with write_file or echo redirection.");
          }
          throw blocked("heredocs ('<<') are not supported; write the file with write_file or echo redirection.");
        }
        if (n === '>') { this.i += 2; op = '<>'; }
        else if (n === '&') { this.i += 2; op = '<&'; }
        else { this.i += 1; op = '<'; }
      } else {
        throw blocked('unexpected redirect operator.');
      }
    }

    if (op === '>&' || op === '<&') {
      this.skipInlineSpaces();
      if (this.looksLikeAllDigitsToken()) {
        let j = this.i;
        while (j < this.text.length && isDigit(this.text[j]!)) j++;
        this.i = j;
        return {
          start,
          end: this.i,
          raw: this.text.slice(start, this.i),
          fd,
          op,
          target: null,
        };
      }
    }

    this.skipInlineSpaces();
    const t = this.peek();
    if (
      t === undefined || t === '\n' || t === ';' || t === '|' || t === '&'
      || t === '<' || t === '>' || t === ')' || t === '(' || t === '#'
    ) {
      throw blocked(`redirect '${op}' is missing a target.`);
    }
    const target = this.parseWord();
    if (target.end === target.start) {
      throw blocked(`redirect '${op}' is missing a target.`);
    }
    return {
      start,
      end: this.i,
      raw: this.text.slice(start, this.i),
      fd,
      op,
      target,
    };
  }

  private parseWord(): Word {
    const start = this.i;
    const parts: WordPart[] = [];
    let text = '';

    const pushLit = (value: string, quoted: boolean, partStart: number, partEnd: number): void => {
      if (value.length === 0) return;
      text += value;
      const last = parts[parts.length - 1];
      if (last !== undefined && last.kind === 'lit' && last.quoted === quoted) {
        last.text += value;
        last.end = partEnd;
      } else {
        parts.push({ kind: 'lit', text: value, quoted, start: partStart, end: partEnd });
      }
    };
    const appendRaw = (raw: string): void => {
      text += raw;
    };

    while (this.i < this.text.length) {
      const c = this.text[this.i]!;
      if (isWordDelimiter(c)) break;

      if (c === '\\') {
        const ls = this.i;
        const n = this.text[this.i + 1];
        if (n === undefined) { pushLit('\\', false, ls, ls + 1); this.i++; continue; }
        if (n === '\n') { this.i += 2; continue; }
        pushLit(n, false, ls, ls + 2);
        this.i += 2;
        continue;
      }

      if (c === "'") {
        const ls = this.i;
        const close = skipSingle(this.text, this.i);
        if (close < 0) throw blocked('unterminated single quote.');
        const content = this.text.slice(this.i + 1, close - 1);
        pushLit(content, true, ls, close);
        this.i = close;
        continue;
      }

      if (c === '"') {
        const quoteStart = this.i;
        this.i++;
        let lit = '';
        let litStart = quoteStart;
        const flushLit = (): void => {
          if (lit.length > 0) { pushLit(lit, true, litStart, this.i); lit = ''; }
        };
        let closed = false;
        while (this.i < this.text.length) {
          const d = this.text[this.i]!;
          if (d === '"') { this.i++; closed = true; break; }
          if (d === '\\') {
            if (lit.length === 0) litStart = this.i;
            const n = this.text[this.i + 1];
            if (n === undefined) { lit += '\\'; this.i++; continue; }
            if (n === '\n') { this.i += 2; continue; }
            if (n === '"' || n === '\\' || n === '$' || n === '`') {
              lit += n;
              this.i += 2;
              continue;
            }
            lit += '\\' + n;
            this.i += 2;
            continue;
          }
          if (d === '$') {
            flushLit();
            this.parseDollar(parts, pushLit, appendRaw, true);
            continue;
          }
          if (d === '`') {
            flushLit();
            const btStart = this.i;
            const close = skipBacktick(this.text, this.i);
            if (close < 0) throw blocked('unterminated backtick substitution.');
            const raw = this.text.slice(this.i, close);
            const body = raw.slice(1, -1);
            const script = parseScriptText(body, this.dialect);
            parts.push({ kind: 'subst', raw, script, dialect: this.dialect, start: btStart, end: close });
            appendRaw(raw);
            this.i = close;
            continue;
          }
          if (lit.length === 0) litStart = this.i;
          lit += d;
          this.i++;
        }
        if (!closed) throw blocked('unterminated double quote.');
        flushLit();
        continue;
      }

      if (c === '$') {
        this.parseDollar(parts, pushLit, appendRaw, false);
        continue;
      }

      if (c === '`') {
        const btStart = this.i;
        const close = skipBacktick(this.text, this.i);
        if (close < 0) throw blocked('unterminated backtick substitution.');
        const raw = this.text.slice(this.i, close);
        const body = raw.slice(1, -1);
        const script = parseScriptText(body, this.dialect);
        parts.push({ kind: 'subst', raw, script, dialect: this.dialect, start: btStart, end: close });
        appendRaw(raw);
        this.i = close;
        continue;
      }

      const ls = this.i;
      pushLit(c, false, ls, ls + 1);
      this.i++;
    }

    const end = this.i;
    return { start, end, raw: this.text.slice(start, end), parts, text };
  }

  private parseDollar(
    parts: WordPart[],
    pushLit: (value: string, quoted: boolean, partStart: number, partEnd: number) => void,
    appendRaw: (raw: string) => void,
    inDouble: boolean,
  ): void {
    const start = this.i;
    const next = this.text[this.i + 1];

    if (next === undefined) { pushLit('$', inDouble, start, start + 1); this.i++; return; }

    if (next === "'") {
      if (inDouble) { pushLit('$', inDouble, start, start + 1); this.i++; return; }
      throw blocked("$'...' quoting is not supported; use single or double quotes.");
    }
    if (next === '"') {
      if (inDouble) { pushLit('$', inDouble, start, start + 1); this.i++; return; }
      throw blocked('$"..." quoting is not supported; use double quotes.');
    }

    if (next === '(') {
      if (this.text[this.i + 2] === '(') {
        const arith = this.scanArithmetic(start);
        if (this.dialect === 'bun') {
          throw blocked(
            'arithmetic expansion $((...)) is not supported; use $(...) with a command that computes the value.',
          );
        }
        parts.push({ kind: 'arith', raw: arith.raw, start, end: arith.end });
        appendRaw(arith.raw);
        this.i = arith.end;
        return;
      }
      const close = skipParen(this.text, this.i + 1);
      if (close < 0) throw blocked('unterminated command substitution $(...).');
      const raw = this.text.slice(start, close + 1);
      const body = this.text.slice(start + 2, close);
      const script = parseScriptText(body, this.dialect);
      parts.push({ kind: 'subst', raw, script, dialect: this.dialect, start, end: close + 1 });
      appendRaw(raw);
      this.i = close + 1;
      return;
    }

    if (next === '{') {
      const close = this.findBraceClose(start + 2);
      if (close < 0) throw blocked('unterminated ${...} expansion.');
      const raw = this.text.slice(start, close + 1);
      const content = this.text.slice(start + 2, close);
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(content)) {
        parts.push({ kind: 'var', name: content, braced: true, raw, start, end: close + 1 });
        appendRaw(raw);
        this.i = close + 1;
        return;
      }
      if (this.dialect === 'bun') {
        throw blocked(
          `parameter expansion \${${content}} is not supported; use a simple $NAME variable or a literal value.`,
        );
      }
      parts.push({ kind: 'dollar', raw, start, end: close + 1 });
      appendRaw(raw);
      this.i = close + 1;
      return;
    }

    if (/[0-9?@*#$!-]/.test(next)) {
      const raw = '$' + next;
      if (this.dialect === 'bun') {
        throw blocked(`special parameter '${raw}' is not supported; use a literal value.`);
      }
      parts.push({ kind: 'dollar', raw, start, end: start + 2 });
      appendRaw(raw);
      this.i += 2;
      return;
    }

    if (/[A-Za-z_]/.test(next)) {
      let j = this.i + 1;
      while (j < this.text.length && /[A-Za-z0-9_]/.test(this.text[j]!)) j++;
      const name = this.text.slice(this.i + 1, j);
      const raw = this.text.slice(start, j);
      parts.push({ kind: 'var', name, braced: false, raw, start, end: j });
      appendRaw(raw);
      this.i = j;
      return;
    }

    pushLit('$', inDouble, start, start + 1);
    this.i++;
  }

  private scanArithmetic(start: number): { raw: string; end: number } {
    let j = start + 3;
    let depth = 2;
    while (j < this.text.length && depth > 0) {
      const c = this.text[j]!;
      if (c === '(') depth++;
      else if (c === ')') depth--;
      j++;
    }
    if (depth !== 0) {
      throw blocked('unterminated arithmetic expansion $((...)).');
    }
    return { raw: this.text.slice(start, j), end: j };
  }

  private findBraceClose(from: number): number {
    let j = from;
    let depth = 1;
    while (j < this.text.length) {
      const c = this.text[j]!;
      if (c === '\\') { j += 2; continue; }
      if (c === "'") {
        const e = skipSingle(this.text, j);
        if (e < 0) return -1;
        j = e;
        continue;
      }
      if (c === '"') {
        const e = skipDouble(this.text, j);
        if (e < 0) return -1;
        j = e;
        continue;
      }
      if (c === '{') { depth++; j++; continue; }
      if (c === '}') { depth--; if (depth === 0) return j; j++; continue; }
      j++;
    }
    return -1;
  }
}

function parseScriptText(text: string, dialect: Dialect): Script {
  return new Parser(text, dialect).parseScript();
}

export function parseShell(text: string, dialect: Dialect = 'bun'): ParseResult {
  try {
    const script = parseScriptText(text, dialect);
    return { ok: true, script };
  } catch (err) {
    if (err instanceof ParseError) {
      return { ok: false, rule: 'unsupported-syntax', message: err.message };
    }
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, rule: 'unsupported-syntax', message: `Blocked: ${message}` };
  }
}
