import { describe, test, expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseShell } from './shell_parse';
import type {
  Dialect,
  ParseResult,
  Script,
  SimpleCommand,
  Word,
  Redirect,
} from './shell_parse';

function ok(text: string, dialect: Dialect = 'bun') {
  const result = parseShell(text, dialect);
  if (!result.ok) {
    throw new Error(`expected ok, got: ${result.message}`);
  }
  return result.script;
}

function fail(text: string, dialect: Dialect = 'bun') {
  const result = parseShell(text, dialect);
  if (result.ok) {
    throw new Error(`expected failure for: ${text}`);
  }
  expect(result.rule).toBe('unsupported-syntax');
  expect(result.message.startsWith('Blocked: ')).toBe(true);
  return result.message;
}

function firstSimple(script: Script): SimpleCommand {
  const item = script.items[0];
  expect(item).toBeDefined();
  const cmd = item!.pipeline.commands[0];
  expect(cmd).toBeDefined();
  expect(cmd!.kind).toBe('simple');
  return cmd as SimpleCommand;
}

function ws(word: Word): string {
  return word.text;
}

describe('parseShell — spans and raw slices', () => {
  test('word spans slice back to raw', () => {
    const text = 'cat artifacts/a.txt';
    const script = ok(text);
    const cmd = firstSimple(script);
    expect(cmd.words).toHaveLength(2);
    expect(cmd.words[0]).toMatchObject({ start: 0, end: 3, raw: 'cat', text: 'cat' });
    expect(cmd.words[1]).toMatchObject({
      start: 4,
      end: text.length,
      raw: 'artifacts/a.txt',
      text: 'artifacts/a.txt',
    });
    for (const w of cmd.words) {
      expect(w.raw).toBe(text.slice(w.start, w.end));
    }
  });

  test('redirect spans slice back to raw and nested target has its own span', () => {
    const text = 'echo hi > out.txt';
    const script = ok(text);
    const cmd = firstSimple(script);
    expect(cmd.redirects).toHaveLength(1);
    const r = cmd.redirects[0]!;
    expect(r.op).toBe('>');
    expect(r.fd).toBeNull();
    expect(r.start).toBe(8);
    expect(r.end).toBe(text.length);
    expect(r.raw).toBe(text.slice(r.start, r.end));
    expect(r.raw).toBe('> out.txt');
    expect(r.target).not.toBeNull();
    const t = r.target!;
    expect(t.raw).toBe('out.txt');
    expect(t.raw).toBe(text.slice(t.start, t.end));
  });
});

describe('parseShell — quoting, escaping, concatenation', () => {
  test('single quotes strip quotes and keep spaces', () => {
    const cmd = firstSimple(ok("echo 'a b'"));
    expect(ws(cmd.words[1]!)).toBe('a b');
    expect(cmd.words[1]!.parts).toEqual([{ kind: 'lit', text: 'a b', quoted: true, start: 5, end: 10 }]);
  });

  test('backslash escapes a space and marks the lit unquoted', () => {
    const cmd = firstSimple(ok('echo a\\ b'));
    expect(ws(cmd.words[1]!)).toBe('a b');
    expect(cmd.words[1]!.parts).toEqual([{ kind: 'lit', text: 'a b', quoted: false, start: 5, end: 9 }]);
  });

  test('double quotes and concatenation keep source order', () => {
    const text = 'echo a"b"\'c\'d';
    const cmd = firstSimple(ok(text));
    const w = cmd.words[1]!;
    expect(w.text).toBe('abcd');
    expect(w.raw).toBe('a"b"\'c\'d');
    expect(w.raw).toBe(text.slice(w.start, w.end));
    expect(w.parts).toEqual([
      { kind: 'lit', text: 'a', quoted: false, start: 5, end: 6 },
      { kind: 'lit', text: 'bc', quoted: true, start: 7, end: 12 },
      { kind: 'lit', text: 'd', quoted: false, start: 12, end: 13 },
    ]);
  });

  test('escaped quotes inside single quotes', () => {
    const cmd = firstSimple(ok("echo 'it'\\''s'"));
    expect(ws(cmd.words[1]!)).toBe("it's");
  });

  test('variable expansion is kept in raw source form', () => {
    const cmd = firstSimple(ok('echo $X ${NAME}'));
    expect(ws(cmd.words[1]!)).toBe('$X');
    expect(cmd.words[1]!.parts).toEqual([
      { kind: 'var', name: 'X', braced: false, raw: '$X', start: 5, end: 7 },
    ]);
    expect(ws(cmd.words[2]!)).toBe('${NAME}');
    expect(cmd.words[2]!.parts).toEqual([
      { kind: 'var', name: 'NAME', braced: true, raw: '${NAME}', start: 8, end: 15 },
    ]);
  });

  test('a quoted path word keeps the expansion raw in text', () => {
    const cmd = firstSimple(ok('cat "artifacts/a/$(date +%F).txt"'));
    const w = cmd.words[1]!;
    expect(w.text).toBe('artifacts/a/$(date +%F).txt');
    expect(w.raw).toBe('"artifacts/a/$(date +%F).txt"');
    expect(w.parts).toEqual([
      { kind: 'lit', text: 'artifacts/a/', quoted: true, start: 5, end: 17 },
      expect.objectContaining({ kind: 'subst', raw: '$(date +%F)', dialect: 'bun', start: 17, end: 28 }),
      { kind: 'lit', text: '.txt', quoted: true, start: 28, end: 33 },
    ]);
  });

  test('double-quote backslash keeps only the special escapes', () => {
    const cmd = firstSimple(ok('echo "a\\"b\\\\c\\td"'));
    expect(ws(cmd.words[1]!)).toBe('a"b\\c\\td');
  });
});

describe('parseShell — redirects', () => {
  test('all redirect operators parse with correct op and target', () => {
    const cases: Array<[string, Redirect['op'], boolean]> = [
      ['echo < in', '<', true],
      ['echo > out', '>', true],
      ['echo >> out', '>>', true],
      ['echo >| out', '>|', true],
      ['echo <> io', '<>', true],
      ['echo &> out', '&>', true],
      ['echo &>> out', '&>>', true],
    ];
    for (const [text, op, hasTarget] of cases) {
      const cmd = firstSimple(ok(text));
      expect(cmd.redirects).toHaveLength(1);
      const r = cmd.redirects[0]!;
      expect(r.op).toBe(op);
      expect(r.fd).toBeNull();
      expect(r.target !== null).toBe(hasTarget);
      expect(r.raw).toBe(text.slice(r.start, r.end));
    }
  });

  test('numeric fd prefixes attach and slice correctly', () => {
    const text = 'cmd 2> err 3>> log';
    const cmd = firstSimple(ok(text));
    expect(cmd.redirects).toHaveLength(2);
    const [a, b] = cmd.redirects;
    expect(a).toMatchObject({ fd: 2, op: '>' });
    expect(a!.target!.text).toBe('err');
    expect(a!.raw).toBe('2> err');
    expect(b).toMatchObject({ fd: 3, op: '>>' });
    expect(b!.target!.text).toBe('log');
    expect(b!.raw).toBe('3>> log');
  });

  test('2>&1 and >&2 are fd duplications with null target', () => {
    const script = ok('cmd 2>&1');
    const cmd = firstSimple(script);
    const r = cmd.redirects[0]!;
    expect(r.fd).toBe(2);
    expect(r.op).toBe('>&');
    expect(r.target).toBeNull();
    expect(r.raw).toBe('2>&1');
    expect(r.raw).toBe('cmd 2>&1'.slice(r.start, r.end));

    const cmd2 = firstSimple(ok('cmd >&2'));
    const r2 = cmd2.redirects[0]!;
    expect(r2.fd).toBeNull();
    expect(r2.op).toBe('>&');
    expect(r2.target).toBeNull();
    expect(r2.raw).toBe('>&2');
  });

  test('<&0 is a duplication', () => {
    const cmd = firstSimple(ok('cmd 0<&3'));
    const r = cmd.redirects[0]!;
    expect(r).toMatchObject({ fd: 0, op: '<&', target: null, raw: '0<&3' });
  });

  test('&> followed by a non-digit word still requires a target word', () => {
    const cmd = firstSimple(ok('cmd &>2file'));
    const r = cmd.redirects[0]!;
    expect(r.op).toBe('&>');
    // '&>' always targets a Word, so 2file is the target word.
    expect(r.target!.text).toBe('2file');
  });
});

describe('parseShell — list operators and pipelines', () => {
  test('&& || ; and newline separators with opAfter', () => {
    const script = ok('a && b || c; d\ne');
    expect(script.items).toHaveLength(5);
    expect(script.items.map(i => i.opAfter)).toEqual(['&&', '||', ';', '\n', null]);
    expect(script.items.map(i => firstSimple({ items: [i] }).words[0]!.text)).toEqual([
      'a', 'b', 'c', 'd', 'e',
    ]);
  });

  test('| splits a pipeline into commands', () => {
    const script = ok('echo a | cat | wc -l');
    expect(script.items).toHaveLength(1);
    const pipeline = script.items[0]!.pipeline;
    expect(pipeline.commands).toHaveLength(3);
    expect((pipeline.commands[0] as SimpleCommand).words.map(ws)).toEqual(['echo', 'a']);
    expect((pipeline.commands[1] as SimpleCommand).words.map(ws)).toEqual(['cat']);
    expect((pipeline.commands[2] as SimpleCommand).words.map(ws)).toEqual(['wc', '-l']);
  });

  test('subshell at command position', () => {
    const text = '(cd artifacts && ls)';
    const script = ok(text);
    const cmd = script.items[0]!.pipeline.commands[0]!;
    expect(cmd.kind).toBe('subshell');
    if (cmd.kind !== 'subshell') return;
    expect(cmd.script.items).toHaveLength(2);
    expect(cmd.script.items[0]!.opAfter).toBe('&&');
    // Spans are relative to the body substring "cd artifacts && ls".
    const inner = cmd.script.items[0]!.pipeline.commands[0] as SimpleCommand;
    expect(inner.words[0]).toMatchObject({ start: 0, end: 2, raw: 'cd' });
    expect(inner.words[1]!.raw).toBe('artifacts');
  });

  test('subshell participates in a pipeline', () => {
    const pipeline = ok('(echo a) | cat').items[0]!.pipeline;
    expect(pipeline.commands).toHaveLength(2);
    expect(pipeline.commands[0]!.kind).toBe('subshell');
  });
});

describe('parseShell — substitutions', () => {
  test('part spans slice back to source and give the bodyStart offset', () => {
    const text = 'cat "artifacts/a/$(date +%F).txt" `pwd`';
    const cmd = firstSimple(ok(text));
    const sub = cmd.words[1]!.parts.find(p => p.kind === 'subst');
    expect(sub).toBeDefined();
    expect(sub!.kind).toBe('subst');
    expect(text.slice(sub!.start, sub!.end)).toBe('$(date +%F)');
    expect(sub!.start + 2).toBe(text.indexOf('date +%F'));
    const bt = cmd.words[2]!.parts[0]!;
    expect(bt.kind).toBe('subst');
    expect(text.slice(bt.start, bt.end)).toBe('`pwd`');
    expect(bt.start + 1).toBe(text.indexOf('pwd'));
  });

  test('$(...) recursive script has spans relative to its body', () => {
    const cmd = firstSimple(ok('echo $(pwd)'));
    const part = cmd.words[1]!.parts[0]!;
    expect(part.kind).toBe('subst');
    if (part.kind !== 'subst') return;
    expect(part.raw).toBe('$(pwd)');
    expect(part.start).toBe(5);
    expect(part.end).toBe(11);
    expect(part.start + 2).toBe(7);
    expect(part.dialect).toBe('bun');
    expect(part.script.items).toHaveLength(1);
    const inner = part.script.items[0]!.pipeline.commands[0] as SimpleCommand;
    expect(inner.words[0]).toMatchObject({ start: 0, end: 3, raw: 'pwd' });
  });

  test('nested $(...) is parsed recursively', () => {
    const cmd = firstSimple(ok('echo $(echo $(echo hi))'));
    const outer = cmd.words[1]!.parts[0]!;
    expect(outer.kind).toBe('subst');
    if (outer.kind !== 'subst') return;
    expect(outer.start).toBe(5);
    expect(outer.start + 2).toBe(7);
    const innerCmd = outer.script.items[0]!.pipeline.commands[0] as SimpleCommand;
    const innerSubstWord = innerCmd.words[1]!;
    expect(innerSubstWord.text).toBe('$(echo hi)');
    const innerPart = innerSubstWord.parts[0]!;
    expect(innerPart.kind).toBe('subst');
    if (innerPart.kind !== 'subst') return;
    expect(innerPart.script.items[0]!.pipeline.commands[0] as SimpleCommand).toMatchObject({
      words: [
        expect.objectContaining({ text: 'echo' }),
        expect.objectContaining({ text: 'hi' }),
      ],
    });
  });

  test('backtick substitution is recursive', () => {
    const cmd = firstSimple(ok('echo `pwd`'));
    const part = cmd.words[1]!.parts[0]!;
    expect(part.kind).toBe('subst');
    if (part.kind !== 'subst') return;
    expect(part.raw).toBe('`pwd`');
    expect(part.start).toBe(5);
    expect(part.end).toBe(10);
    expect(part.start + 1).toBe(6);
    const inner = part.script.items[0]!.pipeline.commands[0] as SimpleCommand;
    expect(inner.words[0]!.text).toBe('pwd');
  });

  test('dialect propagates into nested substitutions', () => {
    const script = ok('echo $(echo $1)', 'posix');
    const cmd = firstSimple(script);
    const part = cmd.words[1]!.parts[0]!;
    if (part.kind !== 'subst') throw new Error('expected subst');
    expect(part.start).toBe(5);
    expect(part.end).toBe(15);
    expect(part.dialect).toBe('posix');
    const inner = part.script.items[0]!.pipeline.commands[0] as SimpleCommand;
    expect(inner.words[1]!.parts).toEqual([{ kind: 'dollar', raw: '$1', start: 5, end: 7 }]);
  });
});

describe('parseShell — assignments, comments, line continuation', () => {
  test('leading assignments are separated from command words', () => {
    const cmd = firstSimple(ok('FOO=bar BAZ=1 echo $FOO'));
    expect(cmd.assignments.map(ws)).toEqual(['FOO=bar', 'BAZ=1']);
    expect(cmd.words.map(ws)).toEqual(['echo', '$FOO']);
    expect(cmd.words[1]!.parts[0]).toEqual({ kind: 'var', name: 'FOO', braced: false, raw: '$FOO', start: 19, end: 23 });
  });

  test('assignment-only command', () => {
    const cmd = firstSimple(ok('A=1'));
    expect(cmd.assignments.map(ws)).toEqual(['A=1']);
    expect(cmd.words).toEqual([]);
  });

  test('an assignment-looking word after the command word is a normal word', () => {
    const cmd = firstSimple(ok('env FOO=bar'));
    expect(cmd.assignments).toEqual([]);
    expect(cmd.words.map(ws)).toEqual(['env', 'FOO=bar']);
  });

  test('comments at word start are ignored', () => {
    const script = ok('echo hi # trailing comment\nls');
    expect(script.items).toHaveLength(2);
    expect((script.items[0]!.pipeline.commands[0] as SimpleCommand).words.map(ws)).toEqual([
      'echo', 'hi',
    ]);
    expect((script.items[1]!.pipeline.commands[0] as SimpleCommand).words.map(ws)).toEqual(['ls']);
  });

  test('a leading comment-only line is dropped', () => {
    const script = ok('# just a comment\necho hi');
    expect(script.items).toHaveLength(1);
    expect((script.items[0]!.pipeline.commands[0] as SimpleCommand).words.map(ws)).toEqual([
      'echo', 'hi',
    ]);
  });

  test('# inside a word is literal', () => {
    const cmd = firstSimple(ok('echo foo#bar'));
    expect(cmd.words.map(ws)).toEqual(['echo', 'foo#bar']);
  });

  test('backslash-newline is a line continuation (outside and inside words)', () => {
    const outside = firstSimple(ok('echo a \\\n b'));
    expect(outside.words.map(ws)).toEqual(['echo', 'a', 'b']);

    const insideText = 'echo a\\\nb';
    const inside = firstSimple(ok(insideText));
    expect(inside.words.map(ws)).toEqual(['echo', 'ab']);
    expect(inside.words[1]!.raw).toBe(insideText.slice(inside.words[1]!.start, inside.words[1]!.end));
  });
});

describe('parseShell — empty input and dropped empties', () => {
  test('empty and whitespace-only input', () => {
    expect(ok('').items).toEqual([]);
    expect(ok('   ').items).toEqual([]);
    expect(ok(';').items).toEqual([]);
    expect(ok('\n\n').items).toEqual([]);
    expect(ok(' ; \n ; ').items).toEqual([]);
  });
});

describe('parseShell — fail-closed constructs (bun dialect)', () => {
  test('heredocs and here-strings', () => {
    fail('cat <<EOF');
    fail('cat <<-EOF');
    fail('cat <<< hi');
  });

  test('process substitution', () => {
    fail('cat <(ls)');
    fail('cat >(ls)');
  });

  test("ANSI-C quoting $'...'", () => {
    fail("echo $'x'");
  });

  test('brace groups and [[ and !', () => {
    fail('{ echo a; }');
    fail('}');
    fail('[[ -f x ]]');
    fail('! echo hi');
  });

  test('keyword commands', () => {
    const cases = [
      'if true; then echo x; fi',
      'for x in a; do echo $x; done',
      'while true; do echo x; done',
      'until true; do echo x; done',
      'do echo x',
      'done',
      'case x in a) echo;; esac',
      'esac',
      'select x in a; do echo; done',
      'function foo { echo; }',
      'coproc ls',
      'in x',
      'else echo x',
      'elif x',
      'then echo x',
      'fi',
    ];
    for (const c of cases) fail(c);
  });

  test('function definitions', () => {
    fail('foo() { echo; }');
    fail('foo () { echo; }');
  });

  test('background & and |&', () => {
    fail('echo a & echo b');
    fail('echo a |& cat');
  });

  test('$((...)) arithmetic in bun', () => {
    const msg = fail('echo $((1+2))');
    expect(msg).toContain('$((...))');
  });

  test('${x...} non-simple expansions in bun', () => {
    fail('echo ${x:-y}');
    fail('echo ${#x}');
    fail('echo ${x/a/b}');
  });

  test('special parameters in bun', () => {
    for (const p of ['$1', '$?', '$@', '$*', '$#', '$$', '$!']) {
      fail(`echo ${p}`);
    }
  });

  test('unterminated quotes and substitutions', () => {
    fail("echo 'abc");
    fail('echo "abc');
    fail('echo $(ls');
    fail('echo `ls');
    fail('echo $((1+2)');
  });

  test('stray ) and missing commands', () => {
    fail('echo )');
    fail(')');
    fail('echo a &&');
    fail('echo a ||');
    fail('&& echo a');
    fail('echo a |');
  });

  test('redirects missing a target', () => {
    fail('echo hi >');
    fail('echo hi >&');
  });

  test('every failure message starts with "Blocked: " and names the construct', () => {
    const msg = fail('echo a & echo b');
    expect(msg).toContain('&');
    expect(fail('cat <<EOF')).toContain('heredoc');
    expect(fail('for x in a; do echo $x; done')).toContain("'for'");
  });
});

describe('parseShell — posix dialect', () => {
  test('$((...)) becomes an arith part', () => {
    const cmd = firstSimple(ok('echo $((1+2))', 'posix'));
    const w = cmd.words[1]!;
    expect(w.text).toBe('$((1+2))');
    expect(w.parts).toEqual([{ kind: 'arith', raw: '$((1+2))', start: 5, end: 13 }]);
  });

  test('${x:-y} becomes a dollar part', () => {
    const cmd = firstSimple(ok('echo ${x:-y}', 'posix'));
    const w = cmd.words[1]!;
    expect(w.text).toBe('${x:-y}');
    expect(w.parts).toEqual([{ kind: 'dollar', raw: '${x:-y}', start: 5, end: 12 }]);
  });

  test('special parameters become dollar parts', () => {
    const cmd = firstSimple(ok('echo $1 $? $@', 'posix'));
    expect(cmd.words.slice(1).map(w => w.parts)).toEqual([
      [{ kind: 'dollar', raw: '$1', start: 5, end: 7 }],
      [{ kind: 'dollar', raw: '$?', start: 8, end: 10 }],
      [{ kind: 'dollar', raw: '$@', start: 11, end: 13 }],
    ]);
  });

  test('simple ${NAME} and $NAME stay var parts in posix', () => {
    const cmd = firstSimple(ok('echo ${NAME} $NAME', 'posix'));
    expect(cmd.words[1]!.parts).toEqual([
      { kind: 'var', name: 'NAME', braced: true, raw: '${NAME}', start: 5, end: 12 },
    ]);
    expect(cmd.words[2]!.parts).toEqual([
      { kind: 'var', name: 'NAME', braced: false, raw: '$NAME', start: 13, end: 18 },
    ]);
  });

  test('$((  is recognised before $( in both dialects', () => {
    const script = ok('echo $((1+2))', 'posix');
    const part = firstSimple(script).words[1]!.parts[0]!;
    expect(part.kind).toBe('arith');
  });

  test('posix still fails closed on keywords, background and heredocs', () => {
    fail('if true; then echo x; fi', 'posix');
    fail('echo a & echo b', 'posix');
    fail('cat <<EOF', 'posix');
    fail('echo )', 'posix');
  });
});

// ---------------------------------------------------------------------------
// Differential corpus vs real bash
// ---------------------------------------------------------------------------

const bashAvailable = process.platform !== 'win32' && !!Bun.which('bash');

const literalCorpus: string[] = [
  "printf '%s\\n' a b",
  "printf '%s\\n' 'a b' \"c d\"",
  "printf '%s\\n' a\\ b",
  "printf '%s\\n' a\"b\"'c'd",
  "printf '%s\\n' 'it'\\''s'",
  "printf '%s\\n' \"a b\" c",
  "printf '%s\\n' x\"y z\"w",
  "printf '%s\\n' a\\\\b",
  "printf '%s\\n' 'a\"b'",
  "printf '%s\\n' \"it's\"",
  "printf '%s\\n'   a    b   ",
  "printf '%s\\n' -- -x",
  "printf '%s\\n' ' leading'",
  "printf '%s\\n' \"tab\\there\"",
  "printf '%s\\n' '' x",
  "printf '%s\\n' \"a\"\"b\" \"c\"'d'",
  "printf '%s\\n' a\\'b",
];

describe('parseShell — differential corpus vs bash', () => {
  test.skipIf(!bashAvailable)('parsed words match bash printf output', () => {
    const dir = mkdtempSync(join(tmpdir(), 'podlet-parse-'));
    try {
      for (const snippet of literalCorpus) {
        const script = ok(snippet);
        const cmd = firstSimple(script);
        expect(cmd.words[0]!.text).toBe('printf');
        expect(cmd.words[1]!.text).toBe('%s\\n');
        const parsedArgs = cmd.words.slice(2).map(ws);

        const proc = Bun.spawnSync(['bash', '-c', snippet], {
          cwd: dir,
          stdout: 'pipe',
          stderr: 'pipe',
        });
        expect(proc.exitCode).toBe(0);
        let out = new TextDecoder().decode(proc.stdout);
        if (out.endsWith('\n')) out = out.slice(0, -1);
        const bashLines = out.split('\n');

        expect({ snippet, args: parsedArgs }).toEqual({ snippet, args: bashLines });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Fuzz: never throw, spans stay in bounds
// ---------------------------------------------------------------------------

function checkWord(w: Word, source: string | null): void {
  expect(w.start).toBeLessThan(w.end);
  if (source !== null) {
    expect(w.end).toBeLessThanOrEqual(source.length);
    expect(w.raw).toBe(source.slice(w.start, w.end));
  }
  for (const part of w.parts) {
    if (part.kind === 'subst') {
      const body = part.raw.startsWith('`') ? part.raw.slice(1, -1) : part.raw.slice(2, -1);
      checkScript(part.script, body);
    }
  }
}

function checkRedirect(r: Redirect, source: string | null): void {
  expect(r.start).toBeLessThan(r.end);
  if (source !== null) {
    expect(r.end).toBeLessThanOrEqual(source.length);
    expect(r.raw).toBe(source.slice(r.start, r.end));
  }
  if (r.target !== null) checkWord(r.target, source);
}

function checkScript(script: Script, source: string | null): void {
  for (const item of script.items) {
    for (const cmd of item.pipeline.commands) {
      if (cmd.kind === 'simple') {
        for (const w of cmd.assignments) checkWord(w, source);
        for (const w of cmd.words) checkWord(w, source);
        for (const r of cmd.redirects) checkRedirect(r, source);
      } else {
        checkScript(cmd.script, null);
      }
    }
  }
}

const FUZZ_ALPHABET = [
  'a', 'b', 'c', ' ', "'", '"', '$', '(', ')', '`', '\\', ';', '|', '&',
  '<', '>', '#', '\n', '{', '}', '[', ']', '!', '*', '?', '~', '=', '-', '+',
  '/', '.', '0', '1', '2',
];

function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

describe('parseShell — fuzz', () => {
  test('never throws and keeps spans in bounds', () => {
    const rng = makeRng(0x1234abcd);
    for (let n = 0; n < 500; n++) {
      const length = Math.floor(rng() * 20);
      let input = '';
      for (let k = 0; k < length; k++) {
        const idx = Math.floor(rng() * FUZZ_ALPHABET.length);
        input += FUZZ_ALPHABET[idx]!;
      }

      // Must never throw.
      let result: ParseResult;
      try {
        result = parseShell(input);
      } catch (err) {
        throw new Error(`parseShell threw on ${JSON.stringify(input)}: ${String(err)}`);
      }

      if (result.ok) {
        checkScript(result.script, input);
      } else {
        expect(result.rule).toBe('unsupported-syntax');
        expect(result.message.startsWith('Blocked: ')).toBe(true);
      }
    }
  });
});
