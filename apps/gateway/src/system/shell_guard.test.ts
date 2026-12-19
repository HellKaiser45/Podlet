import { describe, test, expect } from 'bun:test';
import { analyzeShell } from './shell_guard';
import type { ShellUse } from './shell_guard';

function ruleFor(command: string, cwd = 'artifacts'): string | null {
  const result = analyzeShell(command, { cwd });
  return 'violation' in result ? result.violation.rule : null;
}

function messageFor(command: string, cwd = 'artifacts'): string | null {
  const result = analyzeShell(command, { cwd });
  return 'violation' in result ? result.violation.message : null;
}

function allows(command: string, cwd = 'artifacts'): boolean {
  return !('violation' in analyzeShell(command, { cwd }));
}

function usesOf(command: string, cwd = 'artifacts'): ShellUse[] {
  const result = analyzeShell(command, { cwd });
  if ('violation' in result) {
    throw new Error(`expected allowed, got ${result.violation.rule}: ${result.violation.message}`);
  }
  return result.uses;
}

// ---------------------------------------------------------------------------
// Every rule id
// ---------------------------------------------------------------------------

describe('analyzeShell — rule ids', () => {
  test('env-secret', () => {
    expect(ruleFor('echo $API_KEY')).toBe('env-secret');
    expect(ruleFor('echo $MY_TOKEN')).toBe('env-secret');
    expect(ruleFor('echo ${GITHUB_SECRET}')).toBe('env-secret');
  });

  test('env-dump', () => {
    expect(ruleFor('env')).toBe('env-dump');
    expect(ruleFor('printenv')).toBe('env-dump');
    expect(ruleFor('set')).toBe('env-dump');
    expect(ruleFor('declare')).toBe('env-dump');
    expect(ruleFor('compgen')).toBe('env-dump');
    expect(ruleFor('export -p')).toBe('env-dump');
  });

  test('env-interpreter', () => {
    expect(ruleFor('node -e "console.log(process.env)"')).toBe('env-interpreter');
    expect(ruleFor(`python3 -c "open(os.getenv('X'))"`)).toBe('env-interpreter');
    expect(ruleFor(`node -e "console.log(Deno.env)"`)).toBe('env-interpreter');
  });

  test('privilege', () => {
    expect(ruleFor('sudo ls')).toBe('privilege');
    expect(ruleFor('su')).toBe('privilege');
    expect(ruleFor('doas ls')).toBe('privilege');
    expect(ruleFor('pkexec ls')).toBe('privilege');
  });

  test('isolation-escape', () => {
    expect(ruleFor('docker ps')).toBe('isolation-escape');
    expect(ruleFor('systemctl status')).toBe('isolation-escape');
    expect(ruleFor('mount')).toBe('isolation-escape');
  });

  test('home-reference', () => {
    expect(ruleFor('cat ~/.bashrc')).toBe('home-reference');
    expect(ruleFor('cat $HOME/.ssh/id_rsa')).toBe('home-reference');
    expect(ruleFor('cat ${HOME}/secret')).toBe('home-reference');
    expect(ruleFor('cat %USERPROFILE%/secret')).toBe('home-reference');
    expect(ruleFor('cat %HOME%/secret')).toBe('home-reference');
  });

  test('windows-path', () => {
    const bs = String.fromCharCode(92);
    expect(ruleFor('ls C:/Windows/System32/config')).toBe('windows-path');
    expect(ruleFor('ls C:/Windows')).toBe('windows-path');
    expect(ruleFor(`cat '${bs}${bs}server${bs}share${bs}file'`)).toBe('windows-path');
    expect(ruleFor('ls D:')).toBe('windows-path');
  });

  test('absolute-path', () => {
    expect(ruleFor('cat /etc/passwd')).toBe('absolute-path');
    expect(ruleFor('ls /usr/bin')).toBe('absolute-path');
    expect(allows('cat /dev/null')).toBe(true);
  });

  test('parent-traversal', () => {
    expect(ruleFor('cat ../x')).toBe('parent-traversal');
    expect(ruleFor('cat foo/../../bar')).toBe('parent-traversal');
    expect(ruleFor('cd ..')).toBe('parent-traversal');
    expect(ruleFor('d=..; ls')).toBe('parent-traversal');
  });

  test('dotenv-read', () => {
    expect(ruleFor('cat artifacts/.env')).toBe('dotenv-read');
    expect(ruleFor('cat .env')).toBe('dotenv-read');
    expect(ruleFor('cat /proc/self/environ')).toBe('dotenv-read');
  });

  test('write-outside (redirect)', () => {
    expect(ruleFor('echo hi > workspace/out.txt')).toBe('write-outside');
    expect(ruleFor('echo hi > /tmp/out')).toBe('write-outside');
    expect(ruleFor('echo hi > out.txt', 'workspace')).toBe('write-outside');
  });

  test('write-outside-cmd (command argument)', () => {
    expect(ruleFor('rm workspace/foo')).toBe('write-outside-cmd');
    expect(ruleFor('tee out.txt', 'workspace')).toBe('write-outside-cmd');
    expect(ruleFor('mkdir workspace/dir')).toBe('write-outside-cmd');
  });

  test('cd-outside', () => {
    expect(ruleFor('cd')).toBe('cd-outside');
    expect(ruleFor('cd -')).toBe('cd-outside');
    expect(ruleFor('cd a b')).toBe('cd-outside');
    expect(ruleFor('pushd workspace/foo')).toBe('cd-outside');
    expect(ruleFor('popd')).toBe('cd-outside');
    expect(ruleFor('cd skills/foo')).toBe('cd-outside');
    expect(ruleFor('cd $X')).toBe('cd-outside');
    expect(ruleFor('cd foo*')).toBe('cd-outside');
    expect(ruleFor('cd /etc')).toBe('cd-outside');
    expect(ruleFor('cd D:')).toBe('cd-outside');
  });

  test('path-dynamic', () => {
    expect(ruleFor('cat ${d}/secret')).toBe('path-dynamic');
    expect(ruleFor('mkdir -p artifacts/a/$(unknown_command)')).toBe('path-dynamic');
    expect(ruleFor('cat artifacts/$X')).toBe('path-dynamic');
    expect(ruleFor('cat artifacts/{a,b}.txt')).toBe('path-dynamic');
    expect(ruleFor('cat artifacts/**/*.png')).toBe('path-dynamic');
  });

  test('unsupported-syntax', () => {
    for (const cmd of [
      'echo a & echo b',
      'echo a |& cat',
      'echo $((1+2))',
      'echo ${x:-y}',
      'for x in a; do echo $x; done',
    ]) {
      expect(ruleFor(cmd)).toBe('unsupported-syntax');
      expect(messageFor(cmd)!.startsWith('Blocked: ')).toBe(true);
    }
    expect(ruleFor('bash -c "$SCRIPT"')).toBe('unsupported-syntax');
    expect(messageFor('bash -c "$SCRIPT"')).toContain('literal');
  });

  test('messages start with "Blocked: " and never mention a run root', () => {
    const cmds = [
      'cat /etc/passwd',
      'cat ../x',
      'echo hi > workspace/out.txt',
      'cd',
      'cat ${d}/secret',
      'env',
      'sudo ls',
    ];
    for (const cmd of cmds) {
      const msg = messageFor(cmd)!;
      expect(msg.startsWith('Blocked: ')).toBe(true);
      expect(msg.toLowerCase()).not.toContain('run root');
    }
  });
});

// ---------------------------------------------------------------------------
// Validation matrix (rows that need no filesystem)
// ---------------------------------------------------------------------------

describe('analyzeShell — validation matrix', () => {
  test('allowed rows', () => {
    expect(allows('cp artifacts/x.png artifacts/dir/x.png')).toBe(true);
    expect(allows('echo hi > artifacts/output.txt')).toBe(true);
    expect(allows('echo hi > out.txt', 'artifacts')).toBe(true);
    expect(allows('echo hi > artifacts/$(date +%F).txt')).toBe(true);
    expect(allows('$(cd workspace; pwd)', 'artifacts')).toBe(true);
    expect(allows('grep -f artifacts/p.txt artifacts/log.txt')).toBe(true);
    expect(allows('echo "artifacts/foo"')).toBe(true);
    expect(allows('cat "artifacts/my file.txt"')).toBe(true);
    expect(allows('cargo build --target-dir=artifacts/t')).toBe(true);
    expect(allows('bash -c "cat artifacts/x"')).toBe(true);
    expect(allows(`python3 -c "open('out.txt','w')"`)).toBe(true);
    expect(allows('ls file..png')).toBe(true);
    expect(allows('cd trades/IDEA_1 && mkdir -p charts && cp source.png charts/')).toBe(true);
    expect(allows('echo "env is here"')).toBe(true);
  });

  test('blocked rows', () => {
    expect(ruleFor('cp ../../workspace/x.png ./chart.png')).toBe('parent-traversal');
    expect(ruleFor('cd artifacts/foo && ls ..')).toBe('parent-traversal');
    expect(ruleFor('cd .. && cd ..')).toBe('parent-traversal');
    expect(ruleFor('mkdir -p artifacts/a/$(unknown_command)')).toBe('path-dynamic');
    expect(ruleFor('f=$(date +%F); mkdir -p artifacts/a/$f')).toBe('path-dynamic');
    expect(ruleFor('d=..; cat $d/$d/etc/hosts')).toBe('parent-traversal');
    expect(ruleFor('cd artifacts/missing; touch file', 'workspace')).toBe('write-outside-cmd');
    expect(ruleFor('cargo build --target-dir=../../x')).toBe('parent-traversal');
    expect(ruleFor('touch artifacts/{a,b}.txt')).toBe('path-dynamic');
    expect(ruleFor('cat artifacts/**/*.png')).toBe('path-dynamic');
  });
});

// ---------------------------------------------------------------------------
// cwd-state transitions
// ---------------------------------------------------------------------------

describe('analyzeShell — cwd state', () => {
  test('cd into artifacts/foo then a relative write is allowed', () => {
    expect(allows('cd artifacts/foo && touch file', 'workspace')).toBe(true);
    const uses = usesOf('cd artifacts/foo && touch file', 'workspace');
    const touchUse = uses.find(u => u.text === 'file')!;
    expect(touchUse.role).toBe('write');
    expect(touchUse.kind).toBe('relative');
    expect(touchUse.candidates).toEqual(['artifacts/foo/file']);
  });

  test('cd into a missing artifacts subdir with `;` keeps the pre-cd state', () => {
    expect(ruleFor('cd artifacts/missing; touch file', 'workspace')).toBe('write-outside-cmd');
  });

  test('cd artifacts/foo && ls .. is parent-traversal', () => {
    expect(ruleFor('cd artifacts/foo && ls ..', 'workspace')).toBe('parent-traversal');
  });

  test('a substitution cwd change does not escape', () => {
    expect(allows('$(cd workspace; pwd)', 'artifacts')).toBe(true);
    expect(allows('$(cd workspace; pwd) && touch y', 'artifacts')).toBe(true);
  });

  test('a subshell cwd change does not escape', () => {
    expect(allows('(cd workspace); touch y', 'artifacts')).toBe(true);
  });

  test('nested bash -c is scoped to its own state', () => {
    expect(allows('bash -c "cd workspace; pwd"', 'artifacts')).toBe(true);
    expect(ruleFor('bash -c "cd workspace; touch x"', 'artifacts')).toBe('write-outside-cmd');
    expect(allows('bash -c "cd workspace" && touch y', 'artifacts')).toBe(true);
  });

  test('cd use carries the cd role and candidate', () => {
    const uses = usesOf('cd artifacts/foo', 'workspace');
    expect(uses).toHaveLength(1);
    expect(uses[0]).toMatchObject({
      role: 'cd',
      kind: 'rooted',
      text: 'artifacts/foo',
      candidates: ['artifacts/foo'],
    });
  });

  test('relative cd joins against the current cwd', () => {
    const uses = usesOf('cd sub', 'artifacts');
    expect(uses[0]).toMatchObject({ role: 'cd', kind: 'relative', candidates: ['artifacts/sub'] });
    expect(allows('cd sub && touch f', 'artifacts')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Classification rows
// ---------------------------------------------------------------------------

describe('analyzeShell — word classification', () => {
  test('echo treats its arguments as data', () => {
    expect(usesOf('echo artifacts/foo')).toEqual([]);
    expect(usesOf('echo "artifacts/foo"')).toEqual([]);
  });

  test('grep -e / -f and the first positional pattern', () => {
    expect(usesOf('grep -e PAT artifacts/log.txt').map(u => u.text)).toEqual(['artifacts/log.txt']);
    expect(usesOf('grep PAT artifacts/log.txt').map(u => u.text)).toEqual(['artifacts/log.txt']);
    expect(usesOf('grep -f artifacts/p.txt artifacts/log.txt').map(u => u.text)).toEqual([
      'artifacts/p.txt',
      'artifacts/log.txt',
    ]);
  });

  test('sed -i flips positional roles to write', () => {
    const read = usesOf(`sed 's/a/b/' artifacts/x`);
    expect(read[0]).toMatchObject({ role: 'read', text: 'artifacts/x' });
    const write = usesOf(`sed -i 's/a/b/' artifacts/x`);
    expect(write[0]).toMatchObject({ role: 'write', text: 'artifacts/x' });
  });

  test('awk -f value and program positional', () => {
    expect(usesOf(`awk -f artifacts/prog.awk artifacts/in.txt`).map(u => u.text)).toEqual([
      'artifacts/prog.awk',
      'artifacts/in.txt',
    ]);
    expect(usesOf(`awk '{print}' artifacts/in.txt`).map(u => u.text)).toEqual(['artifacts/in.txt']);
  });

  test('interpreter -c body is data, script positional is a path', () => {
    const uses = usesOf(`python3 -c "x" artifacts/script.py`);
    expect(uses.map(u => u.text)).toEqual(['artifacts/script.py']);
    expect(uses[0]!.role).toBe('read');
  });

  test('--target-dir=value is a write path word', () => {
    const uses = usesOf('cargo build --target-dir=artifacts/t');
    expect(uses).toHaveLength(1);
    expect(uses[0]).toMatchObject({
      role: 'write',
      kind: 'rooted',
      text: 'artifacts/t',
      candidates: ['artifacts/t'],
    });
    const cmd = 'cargo build --target-dir=artifacts/t';
    expect(cmd.slice(uses[0]!.start, uses[0]!.end)).toBe('--target-dir=artifacts/t');
  });

  test('[ -f artifacts/x ] treats the rooted argument as a read path', () => {
    const uses = usesOf('[ -f artifacts/x ]');
    expect(uses).toHaveLength(1);
    expect(uses[0]).toMatchObject({ role: 'read', kind: 'rooted', text: 'artifacts/x' });
  });

  test('a rooted command word is a read path', () => {
    const uses = usesOf('artifacts/run.sh');
    expect(uses[0]).toMatchObject({ role: 'read', kind: 'rooted', text: 'artifacts/run.sh' });
  });

  test('wrappers are unwrapped', () => {
    expect(allows('timeout 5 cat artifacts/x')).toBe(true);
    expect(usesOf('timeout 5 cat artifacts/x').map(u => u.text)).toEqual(['artifacts/x']);
    expect(usesOf('command cat artifacts/x').map(u => u.text)).toEqual(['artifacts/x']);
  });
});

// ---------------------------------------------------------------------------
// Uses: spans across substitutions
// ---------------------------------------------------------------------------

describe('analyzeShell — uses from nested substitutions', () => {
  test('$(cat artifacts/x) carries absolute spans into the outer text', () => {
    const cmd = 'echo $(cat artifacts/x)';
    const uses = usesOf(cmd);
    expect(uses).toHaveLength(1);
    const u = uses[0]!;
    expect(u.text).toBe('artifacts/x');
    expect(u.role).toBe('read');
    expect(u.kind).toBe('rooted');
    expect(cmd.slice(u.start, u.end)).toBe('artifacts/x');
    expect(u.start).toBe(cmd.indexOf('artifacts/x'));
  });

  test('backtick substitution spans are offset by one', () => {
    const cmd = 'echo `cat artifacts/x`';
    const uses = usesOf(cmd);
    expect(uses).toHaveLength(1);
    const u = uses[0]!;
    expect(cmd.slice(u.start, u.end)).toBe('artifacts/x');
    expect(u.start).toBe(cmd.indexOf('artifacts/x'));
  });
});

// ---------------------------------------------------------------------------
// Date materialisation rules
// ---------------------------------------------------------------------------

describe('analyzeShell — date widths', () => {
  test('%F is YYYY-MM-DD', () => {
    const uses = usesOf('mkdir -p a/$(date +%F)');
    expect(uses[0]!.kind).toBe('date');
    expect(uses[0]!.dateValue).toMatch(/^a\/\d{4}-\d{2}-\d{2}$/);
    expect(uses[0]!.candidates).toEqual([`artifacts/${uses[0]!.dateValue}`]);
  });

  test('%Y%m%d%H%M%S are zero-padded 2/4 width', () => {
    const uses = usesOf('echo hi > artifacts/$(date +%Y%m%d%H%M%S).txt');
    expect(uses[0]!.kind).toBe('date');
    expect(uses[0]!.dateValue).toMatch(/^artifacts\/\d{14}\.txt$/);
    expect(uses[0]!.candidates[0]).toBe(uses[0]!.dateValue!);
  });

  test('%j is 3 digits and %% is a literal percent', () => {
    expect(usesOf('mkdir -p a/$(date +%j)')[0]!.dateValue).toMatch(/^a\/\d{3}$/);
    expect(usesOf('mkdir -p a/$(date +%%)')[0]!.dateValue).toBe('a/%');
  });

  test('date -u is accepted', () => {
    expect(usesOf('mkdir -p a/$(date -u +%Y)')[0]!.dateValue).toMatch(/^a\/\d{4}$/);
  });

  test('invalid or non-date substitutions are path-dynamic', () => {
    expect(ruleFor('cat artifacts/$(date +%Q)')).toBe('path-dynamic');
    expect(ruleFor('cat artifacts/$(date +%F extra)')).toBe('path-dynamic');
    expect(ruleFor('cat artifacts/$(echo hi)')).toBe('path-dynamic');
    expect(ruleFor('cat artifacts/$(date)')).toBe('path-dynamic');
  });
});
