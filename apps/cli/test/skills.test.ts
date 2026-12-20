import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { main } from '../src/index.ts';

async function runCli(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  let out = '';
  let err = '';
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  (process.stdout as any).write = (chunk: any) => {
    out += String(chunk);
    return true;
  };
  (process.stderr as any).write = (chunk: any) => {
    err += String(chunk);
    return true;
  };
  try {
    const code = await main(argv);
    return { code, stdout: out, stderr: err };
  } finally {
    (process.stdout as any).write = origOut;
    (process.stderr as any).write = origErr;
  }
}

function skillMd(name: string, description: string, body = 'Do the thing.'): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`;
}

describe('podlet skills', () => {
  let home: string;
  let source: string;
  const origHome = process.env.HOME;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'podlet-skills-home-'));
    source = await mkdtemp(join(tmpdir(), 'podlet-skills-src-'));
    process.env.HOME = home;
  });

  afterEach(async () => {
    process.env.HOME = origHome;
    await rm(home, { recursive: true, force: true });
    await rm(source, { recursive: true, force: true });
  });

  async function writeSkill(dir: string, name: string, description: string): Promise<void> {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'SKILL.md'), skillMd(name, description));
  }

  test('add from local dir installs into ~/.podlet/skills/<name>/SKILL.md', async () => {
    await writeSkill(source, 'my-skill', 'A helpful skill');

    const res = await runCli(['skills', 'add', source]);
    expect(res.code).toBe(0);
    const target = join(home, '.podlet', 'skills', 'my-skill', 'SKILL.md');
    expect(existsSync(target)).toBe(true);
    expect(await readFile(target, 'utf8')).toContain('name: my-skill');
    expect(res.stdout).toContain(`installed my-skill -> ${join(home, '.podlet', 'skills', 'my-skill')}`);
  });

  test('add installs the whole skill directory and skips .git/node_modules/.DS_Store', async () => {
    await writeSkill(source, 'dir-skill', 'has extras');
    await writeFile(join(source, 'extra.txt'), 'hello');
    await writeSkill(join(source, '.git'), 'junk', 'nope');
    await writeSkill(join(source, 'node_modules', 'pkg'), 'junk', 'nope');
    await writeFile(join(source, '.DS_Store'), 'junk');

    const res = await runCli(['skills', 'add', source]);
    expect(res.code).toBe(0);
    const targetDir = join(home, '.podlet', 'skills', 'dir-skill');
    expect(existsSync(join(targetDir, 'SKILL.md'))).toBe(true);
    expect(existsSync(join(targetDir, 'extra.txt'))).toBe(true);
    expect(existsSync(join(targetDir, '.git'))).toBe(false);
    expect(existsSync(join(targetDir, 'node_modules'))).toBe(false);
    expect(existsSync(join(targetDir, '.DS_Store'))).toBe(false);
  });

  test('add from a SKILL.md file path works', async () => {
    const dir = join(source, 'nested');
    await writeSkill(dir, 'file-skill', 'from a file');
    const res = await runCli(['skills', 'add', join(dir, 'SKILL.md')]);
    expect(res.code).toBe(0);
    expect(existsSync(join(home, '.podlet', 'skills', 'file-skill', 'SKILL.md'))).toBe(true);
  });

  test('discovers skills in skills/*/ and .claude/skills/*/', async () => {
    await writeSkill(join(source, 'skills', 'alpha'), 'alpha', 'first');
    await writeSkill(join(source, '.claude', 'skills', 'beta'), 'beta', 'second');
    const res = await runCli(['skills', 'add', source, '--list']);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain('alpha — first');
    expect(res.stdout).toContain('beta — second');
  });

  test('existing without --force fails with exit 1; --force overwrites', async () => {
    await writeSkill(source, 'twice', 'v1');
    expect((await runCli(['skills', 'add', source])).code).toBe(0);

    await rm(join(source, 'SKILL.md'));
    await writeSkill(source, 'twice', 'v2');

    const second = await runCli(['skills', 'add', source]);
    expect(second.code).toBe(1);
    expect(second.stderr).toContain('already installed');
    const target = join(home, '.podlet', 'skills', 'twice', 'SKILL.md');
    expect(await readFile(target, 'utf8')).toContain('v1');

    const forced = await runCli(['skills', 'add', source, '--force']);
    expect(forced.code).toBe(0);
    expect(await readFile(target, 'utf8')).toContain('v2');
  });

  test('multiple skills require --skill (exit 2); --list lists candidates; --skill selects', async () => {
    await writeSkill(join(source, 'skills', 'one'), 'one', 'first skill');
    await writeSkill(join(source, 'skills', 'two'), 'two', 'second skill');

    const ambiguous = await runCli(['skills', 'add', source]);
    expect(ambiguous.code).toBe(2);
    expect(ambiguous.stderr).toContain('one');
    expect(ambiguous.stderr).toContain('two');

    const listed = await runCli(['skills', 'add', source, '--list']);
    expect(listed.code).toBe(0);
    expect(listed.stdout).toContain('one — first skill');
    expect(listed.stdout).toContain('two — second skill');
    expect(existsSync(join(home, '.podlet', 'skills'))).toBe(false);

    const nomatch = await runCli(['skills', 'add', source, '--skill', 'zzz']);
    expect(nomatch.code).toBe(2);
    expect(nomatch.stderr).toContain('one');

    const chosen = await runCli(['skills', 'add', source, '--skill', 'o*']);
    expect(chosen.code).toBe(0);
    expect(existsSync(join(home, '.podlet', 'skills', 'one', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(home, '.podlet', 'skills', 'two'))).toBe(false);
  });

  test('--json reports installed array', async () => {
    await writeSkill(source, 'json-skill', 'json output');
    const res = await runCli(['skills', 'add', source, '--json']);
    expect(res.code).toBe(0);
    const parsed = JSON.parse(res.stdout) as { installed: Array<{ name: string; path: string }>; skipped: unknown[] };
    expect(parsed.installed).toHaveLength(1);
    expect(parsed.installed[0].name).toBe('json-skill');
    expect(parsed.installed[0].path).toBe(join(home, '.podlet', 'skills', 'json-skill'));
    expect(parsed.skipped).toEqual([]);
  });

  test('invalid frontmatter fails with exit 1', async () => {
    await writeFile(join(source, 'SKILL.md'), '---\nname: broken\n---\n\nno description\n');
    const res = await runCli(['skills', 'add', source]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain('description');

    await writeFile(join(source, 'SKILL.md'), '# just markdown\n');
    const res2 = await runCli(['skills', 'add', source]);
    expect(res2.code).toBe(1);
  });

  test('no SKILL.md found fails with exit 1', async () => {
    const res = await runCli(['skills', 'add', source]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain(`No SKILL.md found in ${source}`);
  });

  test('list prints human lines and --json shape', async () => {
    const base = join(home, '.podlet', 'skills');
    await mkdir(join(base, 'alpha'), { recursive: true });
    await writeFile(join(base, 'alpha', 'SKILL.md'), skillMd('alpha', 'first skill'));
    await mkdir(join(base, 'broken'), { recursive: true });
    await writeFile(join(base, 'broken', 'SKILL.md'), 'no frontmatter');

    const human = await runCli(['skills', 'list']);
    expect(human.code).toBe(0);
    expect(human.stdout).toContain('alpha — first skill');
    expect(human.stdout).toContain('broken');

    const json = await runCli(['skills', 'list', '--json']);
    expect(json.code).toBe(0);
    const parsed = JSON.parse(json.stdout) as Array<{ name: string; description: string; path: string; valid: boolean }>;
    expect(parsed).toHaveLength(2);
    const alpha = parsed.find((s) => s.name === 'alpha')!;
    expect(alpha.description).toBe('first skill');
    expect(alpha.path).toBe(join(base, 'alpha'));
    expect(alpha.valid).toBe(true);
    const broken = parsed.find((s) => s.name === 'broken')!;
    expect(broken.valid).toBe(false);
    expect(typeof broken.description).toBe('string');
  });

  test('list on a clean HOME is empty', async () => {
    const res = await runCli(['skills', 'list', '--json']);
    expect(res.code).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual([]);
    const human = await runCli(['skills', 'list']);
    expect(human.stdout).toBe('');
  });
});
