import { YAML } from 'bun';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { homedir, tmpdir } from 'node:os';

export interface SkillFrontmatter {
  name: string;
  description: string;
}

export type FrontmatterResult =
  | { ok: true; name: string; description: string }
  | { ok: false; error: string };

export function parseSkillFrontmatter(content: string): FrontmatterResult {
  const text = content.replace(/^\uFEFF/, '');
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) {
    return { ok: false, error: 'missing YAML frontmatter (expected a --- delimited block at the top of SKILL.md)' };
  }
  const raw = match[1];
  let parsed: unknown;
  try {
    parsed = YAML.parse(raw);
  } catch (err) {
    return { ok: false, error: `invalid YAML frontmatter: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'frontmatter must be a YAML mapping with "name" and "description"' };
  }
  const record = parsed as Record<string, unknown>;
  const name = record.name;
  const description = record.description;
  if (typeof name !== 'string' || name.trim() === '') {
    return { ok: false, error: 'missing "name" in frontmatter' };
  }
  if (typeof description !== 'string' || description.trim() === '') {
    return { ok: false, error: 'missing "description" in frontmatter' };
  }
  return { ok: true, name: name.trim(), description: description.trim() };
}

/** HOME override wins so tests can point HOME at a temp dir (Bun caches os.homedir). */
export function defaultHome(): string {
  const envHome = process.env.HOME || process.env.USERPROFILE;
  return envHome && envHome.length > 0 ? envHome : homedir();
}

export function skillsDir(home: string = defaultHome()): string {
  return join(home, '.podlet', 'skills');
}

export function normalizeSkillDirName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, '-');
}

export interface InstalledSkill {
  name: string;
  description: string;
  path: string;
  valid: boolean;
}

export async function listInstalledSkills(home: string = defaultHome()): Promise<InstalledSkill[]> {
  const base = skillsDir(home);
  let entries;
  try {
    entries = await readdir(base, { withFileTypes: true });
  } catch {
    return [];
  }
  const skills: InstalledSkill[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = join(base, entry.name);
    const skillFile = join(dir, 'SKILL.md');
    const exists = await stat(skillFile).then((s) => s.isFile()).catch(() => false);
    if (!exists) continue;
    let description = '';
    let valid = false;
    try {
      const content = await readFile(skillFile, 'utf8');
      const parsed = parseSkillFrontmatter(content);
      if (parsed.ok) {
        description = parsed.description;
        valid = true;
      } else {
        // Best effort description even if the frontmatter is incomplete.
        description = looseDescription(content);
      }
    } catch {
      // Unreadable SKILL.md: still list the directory, marked invalid.
    }
    skills.push({ name: entry.name, description, path: dir, valid });
  }
  skills.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return skills;
}

function looseDescription(content: string): string {
  const match = content.replace(/^\uFEFF/, '').match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return '';
  try {
    const parsed = YAML.parse(match[1]) as Record<string, unknown> | null;
    return typeof parsed?.description === 'string' ? parsed.description.trim() : '';
  } catch {
    return '';
  }
}

export interface DiscoveredSkill {
  /** Absolute path to the SKILL.md file. */
  filePath: string;
  /** Absolute path to the skill directory (parent of SKILL.md). */
  dirPath: string;
  /** Frontmatter name when parseable, else the parent directory name. */
  name: string;
  description: string;
  frontmatter: FrontmatterResult;
}

export async function describeSkillFile(filePath: string): Promise<DiscoveredSkill> {
  const content = await readFile(filePath, 'utf8');
  const frontmatter = parseSkillFrontmatter(content);
  const dirPath = dirname(filePath);
  if (frontmatter.ok) {
    return { filePath, dirPath, name: frontmatter.name, description: frontmatter.description, frontmatter };
  }
  return {
    filePath,
    dirPath,
    name: basename(dirPath),
    description: looseDescription(content),
    frontmatter,
  };
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/** Shallow discovery: `<dir>/SKILL.md`, `<dir>/<name>/SKILL.md`, `<dir>/skills/<name>/SKILL.md`, `<dir>/.claude/skills/<name>/SKILL.md`. */
export async function findSkillFiles(root: string): Promise<string[]> {
  const found = new Set<string>();
  const add = async (path: string) => {
    if (await isFile(path)) found.add(resolve(path));
  };
  const scanChildDirs = async (base: string) => {
    let entries;
    try {
      entries = await readdir(base, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (IGNORED_NAMES.has(entry.name)) continue;
      if (entry.isDirectory() || entry.isSymbolicLink()) {
        await add(join(base, entry.name, 'SKILL.md'));
      }
    }
  };
  await add(join(root, 'SKILL.md'));
  await scanChildDirs(root);
  await scanChildDirs(join(root, 'skills'));
  await scanChildDirs(join(root, '.claude', 'skills'));
  return [...found].sort();
}

export function matchSkillGlob(pattern: string, name: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`).test(name);
}

export interface InstallResult {
  name: string;
  path: string;
}

export type InstallOutcome =
  | { ok: true; result: InstallResult }
  | { ok: false; error: string };

const IGNORED_NAMES = new Set(['.git', 'node_modules', '.DS_Store']);

export async function installDiscoveredSkill(
  skill: DiscoveredSkill,
  options: { home?: string; force?: boolean } = {},
): Promise<InstallOutcome> {
  const home = options.home ?? defaultHome();
  if (!skill.frontmatter.ok) {
    return { ok: false, error: `Invalid SKILL.md at ${skill.filePath}: ${skill.frontmatter.error}` };
  }
  const dirName = normalizeSkillDirName(skill.frontmatter.name || basename(skill.dirPath));
  const base = skillsDir(home);
  const target = join(base, dirName);
  if (existsSync(target) && !options.force) {
    return { ok: false, error: `Skill "${dirName}" already installed at ${target} (use --force to overwrite)` };
  }
  try {
    await mkdir(base, { recursive: true });
    if (options.force && existsSync(target)) {
      await rm(target, { recursive: true, force: true });
    }
    await cp(skill.dirPath, target, {
      recursive: true,
      filter: (src: string) => !IGNORED_NAMES.has(basename(src)),
    });
  } catch (err) {
    return { ok: false, error: `Failed to install "${dirName}": ${err instanceof Error ? err.message : String(err)}` };
  }
  return { ok: true, result: { name: dirName, path: target } };
}

export interface GitHubSource {
  owner: string;
  repo: string;
  ref?: string;
  subdir?: string;
}

export function parseGitHubSource(source: string): GitHubSource | null {
  const trimmed = source.trim();
  const urlMatch = trimmed.match(/^https?:\/\/(?:www\.)?github\.com\/([^/]+)\/([^/]+?)(?:\.git)?(?:\/tree\/([^/]+)(?:\/(.*))?)?\/?$/);
  if (urlMatch) {
    const [, owner, repo, ref, subdir] = urlMatch;
    return { owner, repo, ref, subdir: subdir ? subdir.replace(/\/+$/, '') : undefined };
  }
  if (/^[\w.-]+\/[\w.-]+$/.test(trimmed) && !trimmed.startsWith('/')) {
    const [owner, repo] = trimmed.split('/');
    return { owner, repo: repo.replace(/\.git$/, '') };
  }
  return null;
}

export interface ResolvedSource {
  skills: DiscoveredSkill[];
  cleanup: () => Promise<void>;
}

async function downloadAndExtractGitHub(source: GitHubSource): Promise<{ root: string; cleanup: () => Promise<void> }> {
  const refs = source.ref ? [source.ref] : ['main', 'master'];
  const work = await mkdtemp(join(tmpdir(), 'podlet-skills-'));
  const cleanup = async () => {
    await rm(work, { recursive: true, force: true }).catch(() => {});
  };

  let tarballPath: string | undefined;
  let lastError = '';
  for (const ref of refs) {
    const url = `https://codeload.github.com/${source.owner}/${source.repo}/tar.gz/${encodeURIComponent(ref)}`;
    try {
      const res = await fetch(url);
      if (!res.ok) {
        lastError = `HTTP ${res.status} for ${url}`;
        if (res.status === 404) continue;
        throw new Error(`Failed to download ${url}: HTTP ${res.status}`);
      }
      tarballPath = join(work, 'source.tar.gz');
      await Bun.write(tarballPath, await res.arrayBuffer());
      break;
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('Failed to download')) throw err;
      lastError = err instanceof Error ? err.message : String(err);
    }
  }
  if (!tarballPath) {
    await cleanup();
    throw new Error(`Could not download ${source.owner}/${source.repo}: ${lastError || 'no ref found'}`);
  }

  const extractDir = join(work, 'extract');
  await mkdir(extractDir, { recursive: true });
  const proc = Bun.spawn(['tar', '-xzf', tarballPath, '-C', extractDir], {
    stdin: 'ignore',
    stdout: 'ignore',
    stderr: 'pipe',
  });
  const exitCode = await proc.exited;
  if (exitCode !== 0) {
    const stderr = await new Response(proc.stderr as ReadableStream).text();
    await cleanup();
    throw new Error(`tar failed (exit ${exitCode}): ${stderr.trim()}`);
  }

  const entries = (await readdir(extractDir, { withFileTypes: true })).filter((e) => e.isDirectory());
  if (entries.length === 0) {
    await cleanup();
    throw new Error('Downloaded tarball was empty');
  }
  const top = join(extractDir, entries[0].name);
  const root = source.subdir ? join(top, source.subdir) : top;
  return { root, cleanup };
}

export async function resolveSkillSource(source: string): Promise<ResolvedSource> {
  const localPath = resolve(source);
  if (existsSync(localPath)) {
    const info = await stat(localPath);
    let files: string[];
    if (info.isFile()) {
      if (basename(localPath).toLowerCase() !== 'skill.md') {
        throw new Error(`Not a SKILL.md file: ${source}`);
      }
      files = [localPath];
    } else {
      files = await findSkillFiles(localPath);
    }
    const skills = await Promise.all(files.map(describeSkillFile));
    return { skills, cleanup: async () => {} };
  }

  const gh = parseGitHubSource(source);
  if (!gh) {
    throw new Error(`Source not found: ${source}`);
  }
  const { root, cleanup } = await downloadAndExtractGitHub(gh);
  try {
    if (!existsSync(root)) {
      throw new Error(`Subdirectory not found in repository: ${gh.subdir}`);
    }
    const info = await stat(root);
    const files = info.isFile() ? [root] : await findSkillFiles(root);
    const skills = await Promise.all(files.map(describeSkillFile));
    return { skills, cleanup };
  } catch (err) {
    await cleanup();
    throw err;
  }
}
