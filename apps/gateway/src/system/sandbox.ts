import { join, extname, dirname, basename, resolve, sep } from "path";
import { realpathSync } from "node:fs";
import {
  readdir, unlink, mkdir, rm, stat, rename, copyFile, chmod, symlink, lstat, readlink,
  open,
} from "node:fs/promises";
import type { FileResponse, FileUpload, ResolvedCapabilities } from "../types";
import type { PodletContentPart } from "@podlet/types";
import SkillsManager from "./skills";
import { prepareImage } from "./vision";
import { ChatCompletionContentPart, ChatCompletionUserMessageParam } from "openai/resources.js";
import { createCanvas } from "@napi-rs/canvas";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import * as fflate from 'fflate';
import { SerialQueue } from "../utils/serial-queue";
import { classifyDir, classifyFile, isGitIgnored, approxTokensOf } from "./tree-policy";
import { hasParentSegment } from "./virtual_paths";

const MAX_PDF_PAGES = 20;
// Inline media limits: base64 inflates by ~33% and providers reject huge bodies.
const MAX_INLINE_AUDIO_BYTES = 25 * 1024 * 1024;
const MAX_INLINE_VIDEO_BYTES = 50 * 1024 * 1024;

/**
 * A content part the gateway may emit for an attachment. `input_audio` is not
 * part of every openai type version this repo can resolve, so it is declared
 * here rather than relying on the installed union.
 */
type OutgoingContentPart =
  | PodletContentPart
  | { type: "input_audio"; input_audio: { data: string; format: "wav" | "mp3" } };

/**
 * One row of a directory listing. A HEAVY directory (`.out/`, `target/`, ...)
 * is never expanded: it comes back as a single synthetic entry carrying the
 * file count and total size so the UI can show and download it as one row.
 */
interface FileEntry extends FileResponse {
  isDir?: boolean;
  fileCount?: number;
  bytes?: number;
}

/** Token budget for the injected file tree / repository map. */
const CONTEXT_TREE_BUDGET = 2000;

/** Tree scanning helpers -------------------------------------------------- */
interface HeavySummary {
  rel: string;
  fileCount: number;
  bytes: number;
}

interface ScannedFile {
  rel: string;
  gitIgnored: boolean;
}

interface RootTree {
  text: string;
  scan: ScanResult | null;
  /** Top-level names of GITIGNORED entries. NOISE is never named. */
  ignoredTopNames: string[];
}

interface ScanResult {
  files: ScannedFile[];
  dirs: string[];
  heavy: HeavySummary[];
  omittedCount: number;
  /** Top-level NOISE names hidden from this root, for the omission line. */
  noiseNames: string[];
}

/** Above either of these, the context tree becomes a token-budgeted map. */
const MAP_FILE_THRESHOLD = 2000;
const MAP_TOKEN_THRESHOLD = 8000;

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${Math.round(bytes / (1024 * 1024))} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

/** The one explicit trace of everything a tree level hid. */
function omittedLine(count: number, names: string[]): string {
  const named = names.length > 0 ? ` (${[...names].sort().join(", ")})` : "";
  return `  … ${count} entries omitted${named}`;
}

/** Recursive count + size for a HEAVY directory, which is never expanded. */
async function summarizeDir(dir: string): Promise<{ fileCount: number; bytes: number }> {
  let entries;
  try {
    entries = await readdir(dir, { recursive: true, withFileTypes: true });
  } catch {
    return { fileCount: 0, bytes: 0 };
  }

  let fileCount = 0;
  let bytes = 0;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    fileCount++;
    try {
      bytes += (await stat(join(entry.parentPath, entry.name))).size;
    } catch { /* vanished mid-scan */ }
  }
  return { fileCount, bytes };
}

/** True when the path exists, whatever it is (file, dir or symlink). */
async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

const MANIFEST_NAMES = new Set([
  "package.json", "Cargo.toml", "pyproject.toml", "pom.xml", "build.gradle",
  "settings.gradle", "CMakeLists.txt", "Makefile", "go.mod", "Gemfile",
  "composer.json", "mix.exs",
]);

function isManifest(rel: string): boolean {
  const name = rel.split("/").pop() ?? rel;
  if (MANIFEST_NAMES.has(name)) return true;
  return name.endsWith(".sln") || name.endsWith(".csproj");
}

// ---------------------------------------------------------------------------
// Path primitives
// ---------------------------------------------------------------------------
//
// Every path the app accepts is RELATIVE and carries a mandatory first segment
// naming one of three roots: workspace, artifacts, skills. There is no second
// path language: tools, the shell (whose cwd is the run root) and the frontend
// all speak this one form.

type VirtualRootName = "workspace" | "artifacts" | "skills";

class PathEscape extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PathEscape";
  }
}

/**
 * realpath() that tolerates a path whose tail does not exist yet: the nearest
 * existing ancestor is resolved and the missing tail appended. Necessary
 * because writes target files (and sometimes directories) that do not exist.
 */
function realpathNearest(target: string): string {
  const parts: string[] = [];
  let current = resolve(target);

  for (;;) {
    try {
      const real = realpathSync(current);
      return parts.length > 0 ? join(real, ...parts) : real;
    } catch {
      const parent = dirname(current);
      if (parent === current) return resolve(target);
      parts.unshift(basename(current));
      current = parent;
    }
  }
}

/**
 * Resolve `rel` against `root` and guarantee the result stays inside `root`.
 * The lexical path, the realpath of the parent and the realpath of the final
 * path itself are all checked, so a symlink planted at any component —
 * including the last one — cannot be used to step outside the root.
 */
export function resolveWithin(root: string, rel: string): string {
  if (hasParentSegment(rel)) {
    throw new PathEscape(`Path traversal (..) is not allowed: "${rel}"`);
  }

  const absRoot = resolve(root);
  const abs = resolve(absRoot, rel);

  if (abs !== absRoot && !abs.startsWith(absRoot + sep)) {
    throw new PathEscape(`Path escapes its root: "${rel}"`);
  }

  const realRoot = realpathNearest(absRoot);
  if (abs === absRoot) return realRoot;

  const realParent = realpathNearest(dirname(abs));
  if (realParent !== realRoot && !realParent.startsWith(realRoot + sep)) {
    throw new PathEscape(`Path escapes its root through a symlink: "${rel}"`);
  }

  const result = join(realParent, basename(abs));
  const realFull = realpathNearest(result);
  if (realFull !== realRoot && !realFull.startsWith(realRoot + sep)) {
    throw new PathEscape(`Path escapes its root through a symlink: "${rel}"`);
  }

  return realFull;
}

interface VirtualContext {
  /** The Podlet data directory (parent of workspace/, runs/, skills/). */
  podletDir: string;
  runId: string;
  /** Names of the skills assigned to this run; anything else is off-limits. */
  allowedSkills: string[];
  /**
   * Frontmatter name -> directory under `<podletDir>/skills/` for each allowed
   * skill. A skill is addressed by its name; where its SKILL.md is stored is an
   * internal detail of the scan and need not equal the name.
   */
  skillDirs: Record<string, string>;
}

/** `<podletDir>/runs/<runId>` — the shell cwd and the stable pwd. */
function runRootPath(podletDir: string, runId: string): string {
  return join(podletDir, "runs", runId);
}

/** The real directory backing a virtual root name. */
function rootFor(name: VirtualRootName, ctx: VirtualContext): string {
  switch (name) {
    case "workspace":
      return join(runRootPath(ctx.podletDir, ctx.runId), "workspace");
    case "artifacts":
      return join(runRootPath(ctx.podletDir, ctx.runId), "artifacts");
    case "skills":
      return join(ctx.podletDir, "skills");
  }
}

/** Split `<root>/<rest>` and return both halves, validating the root name. */
function splitVirtual(rel: string): { root: VirtualRootName; rest: string } {
  if (typeof rel !== "string" || rel.trim() === "") {
    throw new PathEscape("Empty path");
  }

  const normalized = rel.trim().replace(/\\/g, "/");

  if (normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized)) {
    throw new PathEscape(`Absolute paths are not allowed: "${rel}"`);
  }

  if (hasParentSegment(normalized)) {
    throw new PathEscape(`Path traversal (..) is not allowed: "${rel}"`);
  }

  const slash = normalized.indexOf("/");
  const head = slash === -1 ? normalized : normalized.slice(0, slash);
  const rest = slash === -1 ? "" : normalized.slice(slash + 1);

  if (head !== "workspace" && head !== "artifacts" && head !== "skills") {
    throw new PathEscape(
      `Path must start with "workspace/", "artifacts/" or "skills/" — received "${rel}"`,
    );
  }

  return { root: head, rest };
}

/** Map a relative virtual path onto its real absolute path, or throw. */
export function resolveVirtual(rel: string, ctx: VirtualContext): string {
  const { root, rest } = splitVirtual(rel);

  if (root === "skills") {
    const slash = rest.indexOf("/");
    const skillName = slash === -1 ? rest : rest.slice(0, slash);
    if (skillName !== "" && !ctx.allowedSkills.includes(skillName)) {
      throw new PathEscape(`Skill not assigned to this run: "${skillName}"`);
    }
    const dir = Object.hasOwn(ctx.skillDirs, skillName) ? ctx.skillDirs[skillName] : undefined;
    // `skills/<name>/<rest>` is served from the skill's real directory.
    if (skillName !== "" && dir !== undefined) {
      const tail = slash === -1 ? "" : rest.slice(slash + 1);
      return resolveWithin(join(ctx.podletDir, "skills"), tail === "" ? dir : `${dir}/${tail}`);
    }
  }

  return resolveWithin(rootFor(root, ctx), rest === "" ? "." : rest);
}

/**
 * Reuse an existing symlink (or replace a stale/missing one) without touching
 * an existing real directory. `type: 'junction'` is only meaningful on
 * Windows; POSIX ignores it, so one call covers every platform.
 */
async function ensureSymlink(target: string, linkPath: string): Promise<void> {
  try {
    const info = await lstat(linkPath);
    if (info.isSymbolicLink()) {
      const current = await readlink(linkPath);
      if (resolve(dirname(linkPath), current) === resolve(target)) return;
      await rm(linkPath, { force: true });
    } else {
      return; // a real file/dir already occupies the name — leave it alone
    }
  } catch {
    // nothing there yet
  }

  try {
    await symlink(target, linkPath, "junction");
  } catch (err) {
    // A concurrent caller may have created the very same link first.
    try {
      const info = await lstat(linkPath);
      if (info.isSymbolicLink()) {
        const current = await readlink(linkPath);
        if (resolve(dirname(linkPath), current) === resolve(target)) return;
      }
    } catch { /* fall through to the warning */ }
    console.warn(`[vfs] Could not link ${linkPath} -> ${target}:`, err);
  }
}

/**
 * One `ensureRunRoot` execution per run root, shared by every concurrent caller
 * (the orchestrator starts all leaf loops at once and parallel sub-agent tool
 * calls each initialize their own loop).
 */
const runRootInFlight = new Map<string, Promise<string>>();

/**
 * Create the per-run layout:
 *   <podletDir>/runs/<runId>/              (run root, shell cwd)
 *   <podletDir>/runs/<runId>/artifacts/    (real, writable)
 *   <podletDir>/runs/<runId>/workspace/    (real; 0755 for the human, read-only for the agent via the tool layer)
 *   <podletDir>/runs/<runId>/skills/<name> -> <podletDir>/skills/<dir>
 */
export async function ensureRunRoot(
  podletDir: string,
  runId: string,
  skills: Array<{ name: string; location: string }> = [],
): Promise<string> {
  const runRoot = runRootPath(podletDir, runId);
  const inFlight = runRootInFlight.get(runRoot);
  if (inFlight) return inFlight;

  const work = (async (): Promise<string> => {
    const workspaceRoot = join(runRoot, "workspace");

    // Workspace is group/world writable by mode so the human can delete and edit
    // files there directly on disk without sudo. It stays read-only FOR THE
    // AGENT through the tool layer (assertWritableRoot).
    await mkdir(workspaceRoot, { recursive: true, mode: 0o755 });
    await mkdir(join(runRoot, "artifacts"), { recursive: true });
    await mkdir(join(runRoot, "skills"), { recursive: true });

    const skillsRoot = resolve(join(runRoot, "skills"));

    for (const skill of skills) {
      const target = skill.location;
      try {
        if (!(await stat(target)).isDirectory()) {
          console.warn(`[vfs] run ${runId}: skill "${skill.name}" resolves to ${target} which is not a directory; not linked`);
          continue;
        }
      } catch {
        console.warn(`[vfs] run ${runId}: skill "${skill.name}" is not installed (no ${target}); nothing to link`);
        continue;
      }
      // The frontmatter name comes from a file on disk, so it is untrusted: it
      // is only usable when it stays a single segment under skills/.
      const linkPath = resolve(join(runRoot, "skills", skill.name));
      if (dirname(linkPath) !== skillsRoot) {
        console.warn(`[vfs] run ${runId}: skill "${skill.name}" has an unusable name; not linked`);
        continue;
      }
      await ensureSymlink(target, linkPath);
    }

    return runRoot;
  })().finally(() => {
    runRootInFlight.delete(runRoot);
  });

  runRootInFlight.set(runRoot, work);
  return work;
}

/**
 * Best-effort writability pre-pass for a deletion.
 *
 * Legacy safety net: older runs (and anything a tool or the shell may have
 * chmodded) can contain directories without owner-write permission. On POSIX
 * such a directory cannot have entries unlinked from it, so
 * `rm(..., { recursive: true })` fails with EACCES and `force: true` does not
 * help (it only swallows ENOENT). Restoring owner-write on every directory
 * lets the removal proceed.
 *
 * Never throws: a missing path, an unsupported filesystem or a single
 * permission error is not a reason to abort a cleanup.
 */
export async function makeTreeRemovable(dirPath: string): Promise<void> {
  let entries;
  try {
    entries = await readdir(dirPath, { recursive: true, withFileTypes: true });
  } catch {
    return; // path absent or unreadable -- nothing to prepare
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try {
      await chmod(join(entry.parentPath, entry.name), 0o755);
    } catch { /* best effort */ }
  }
}

export class VirtualFileSystem {
  private readonly rootDir: string;
  private readonly runId: string;
  private readonly allowedSkills: string[];
  private readonly skillLinks: Array<{ name: string; location: string }>;
  private readonly skillDirs: Record<string, string>;
  private serialQueue = new SerialQueue();

  constructor(
    rootDir: string,
    runId: string,
    options: { skillManager?: SkillsManager; skills?: string[] } = {},
  ) {
    this.rootDir = rootDir;
    this.runId = runId;
    const assigned = options.skills ?? [];
    this.allowedSkills = assigned.filter(
      name => !options.skillManager || !!options.skillManager.availableSkills[name],
    );
    const skillLinks: Array<{ name: string; location: string }> = [];
    const skillDirs: Record<string, string> = {};
    for (const name of this.allowedSkills) {
      const skill = options.skillManager?.availableSkills[name];
      if (!skill) continue;
      if (skill.dir !== undefined) skillDirs[name] = skill.dir;
      skillLinks.push({ name: skill.name, location: skill.location });
    }
    this.skillLinks = skillLinks;
    this.skillDirs = skillDirs;

    const dropped = assigned.filter(name => !this.allowedSkills.includes(name));
    if (dropped.length > 0) {
      console.warn(`[vfs] run ${runId}: skill(s) assigned to the agent but not installed under that name: ${dropped.join(', ')} — access to skills/<name>/ will be denied`);
    }
  }

  // ---------------------------------------------------------------------------
  // Roots / context
  // ---------------------------------------------------------------------------

  get virtualContext(): VirtualContext {
    return {
      podletDir: this.rootDir,
      runId: this.runId,
      allowedSkills: this.allowedSkills,
      skillDirs: this.skillDirs,
    };
  }

  /** `<podletDir>/runs/<runId>` — the shell cwd. */
  get runRoot(): string {
    return runRootPath(this.rootDir, this.runId);
  }

  get allowedSkillNames(): string[] {
    return [...this.allowedSkills];
  }

  /** Resolve a relative virtual path to its real absolute path. */
  resolveVirtual(rel: string): string {
    return resolveVirtual(rel, this.virtualContext);
  }

  /** Create the per-run layout. Safe to call repeatedly. */
  async ensureRunRoot(): Promise<string> {
    return ensureRunRoot(this.rootDir, this.runId, this.skillLinks);
  }

  // ---------------------------------------------------------------------------
  // Upload
  // ---------------------------------------------------------------------------

  /**
   * Store every uploaded file in `dest` as its ORIGINAL bytes.
   *
   * Nothing is parsed, converted or decoded here: a .docx stays a .docx, a text
   * file stays a text file, an .exe stays an .exe. The model is told the file
   * exists at its virtual path and can read or inspect it with its tools.
   */
  async upload(input: FileUpload, dest: VirtualRootName = "workspace"): Promise<FileResponse[]> {
    const destRoot = resolveWithin(rootFor(dest, this.virtualContext), ".");
    await mkdir(destRoot, { recursive: true });

    const writeInto = async (name: string, content: ArrayBuffer | Uint8Array) => {
      const target = resolveWithin(destRoot, name);
      await Bun.write(target, content);
      return target;
    };

    const results = await Promise.all(input.files.map(async (file) => {
      const buffer = await file.arrayBuffer();
      // Only the last path component of a client-supplied name is ever used.
      const safeName = basename(file.name.replace(/\\/g, "/"));
      if (!safeName || safeName === "." || safeName === "..") return null;

      const storedFilename = safeName;
      await writeInto(storedFilename, buffer);

      // Display hint only; the bytes are untouched.
      const fileType: "text" | "image" = file.type.startsWith("image/") ? "image" : "text";

      const vpath = `${dest}/${storedFilename}`;
      return { name: storedFilename, vpath, id: vpath, type: fileType };
    }));

    return results.filter((r): r is FileResponse => r !== null);
  }

  // ---------------------------------------------------------------------------
  // List files
  // ---------------------------------------------------------------------------

  async listFiles(root: VirtualRootName): Promise<FileEntry[]> {
    const realPath = rootFor(root, this.virtualContext);
    let scan: ScanResult;
    try {
      scan = await this.scanRoot(realPath);
    } catch {
      return [];
    }

    const entries: FileEntry[] = scan.files.map(file => {
      const vpath = `${root}/${file.rel}`;
      const isImage = /\.(jpg|jpeg|png|gif|webp|svg|bmp)$/i.test(file.rel);
      return {
        name: file.rel,
        vpath,
        id: vpath,
        type: isImage ? 'image' as const : 'text' as const,
      };
    });

    // HEAVY directories are listed as one synthetic, downloadable row. The UI
    // never expands them client-side; gitignored files stay listed here on
    // purpose — the user may have committed an `.out/`.
    for (const heavy of scan.heavy) {
      const vpath = `${root}/${heavy.rel}/`;
      entries.push({
        name: `${heavy.rel}/`,
        vpath,
        id: vpath,
        type: 'text' as const,
        isDir: true,
        fileCount: heavy.fileCount,
        bytes: heavy.bytes,
      });
    }

    return entries.sort((a, b) => a.name.localeCompare(b.name));
  }

  // ---------------------------------------------------------------------------
  // Error sanitising
  // ---------------------------------------------------------------------------

  /**
   * Replace real filesystem paths in a string with their virtual equivalents.
   * Safe for error messages and JSON output — short OS strings, not file content.
   */
  public sanitizeErrorMessage(error: unknown): string {
    const msg = error instanceof Error ? error.message : String(error);

    const rawReplacements: [string, string][] = [
      [join(this.runRoot, "workspace"), "workspace"],
      [join(this.runRoot, "artifacts"), "artifacts"],
      [join(this.runRoot, "skills"), "skills"],
      [join(this.rootDir, "skills"), "skills"],
      [this.runRoot, ""],
      [this.rootDir, ""],
    ];
    // A skill's real directory name is longer than the generic `skills` entry,
    // so the length sort below already prefers these more specific mappings.
    for (const link of this.skillLinks) {
      rawReplacements.push([link.location, `skills/${link.name}`]);
    }
    // Tool calls may print the realpath form (e.g. a spawned shell's cwd), so
    // every key is matched in both its lexical and its resolved form.
    const expanded: [string, string][] = [];
    for (const [key, value] of rawReplacements) {
      if (key === "") continue;
      const keys = [key];
      try {
        const real = realpathSync(key);
        if (real && real !== key) keys.push(real);
      } catch {
        // The path may not exist (yet); the lexical key still applies.
      }
      for (const k of keys) {
        expanded.push([k, value]);
        // A relative runRoot leaves the separator of the absolute form behind.
        expanded.push([`/${k}`, value]);
      }
    }
    const replacements = expanded
      .filter(([key]) => key !== "")
      .sort((a, b) => b[0].length - a[0].length);

    let result = msg;
    for (const [realRoot, virtualRoot] of replacements) {
      const escaped = realRoot.replace(/[.*+?^${}()|[\]\\]/g, (ch) => "\\" + ch);
      // Boundary-aware: only a key followed by '/', whitespace or the end of
      // the string (captured stdout typically ends with a newline).
      const pattern = new RegExp(`${escaped}(?=$|/|\\s)`, "g");
      result = result.replace(pattern, virtualRoot);
    }
    return result;
  }

  // ---------------------------------------------------------------------------
  // Read operations
  // ---------------------------------------------------------------------------

  /**
   * Returns a BunFile instance. Does not read until .text()/.blob() is called.
   */
  public getFile(vpath: string) {
    return Bun.file(this.resolveVirtual(vpath));
  }

  public async readFileText(vpath: string): Promise<string> {
    return this.getFile(vpath).text();
  }

  /**
   * Read file text by relative path (used by tools that receive relative paths).
   */
  public async readFileTextByVPath(vpath: string): Promise<string> {
    try {
      const realPath = this.resolveVirtual(vpath);
      const file = Bun.file(realPath);
      if (!(await file.exists())) throw new Error('File not found: ' + vpath);
      return file.text();
    } catch (err) {
      throw new Error(this.sanitizeErrorMessage(err));
    }
  }

  // ---------------------------------------------------------------------------
  // Write / update / delete
  // ---------------------------------------------------------------------------

  /**
   * workspace/ and skills/ are read-only through the tools; the human manages
   * workspace/ directly on disk (runs/<runId>/workspace).
   */
  private assertWritableRoot(vpath: string, action: string): void {
    const { root } = splitVirtual(vpath);
    if (root === "artifacts") return;
    throw new Error(
      `Cannot ${action} to "${root}/" — it is read-only. Use artifacts/ for anything you produce.`,
    );
  }

  public async updateFile(
    vpath: string,
    content: string | Blob | ArrayBuffer,
  ): Promise<void> {
    this.assertWritableRoot(vpath, "write");
    const realPath = this.resolveVirtual(vpath);
    await Bun.write(realPath, content);
  }

  public async deleteFile(vpath: string): Promise<void> {
    this.assertWritableRoot(vpath, "delete from");
    const realPath = this.resolveVirtual(vpath);
    await unlink(realPath);
  }

  /**
   * The HUMAN's own file routes (`/api/file/*`) are the only callers of these
   * two methods; the agent never reaches them. The agent's tools call
   * `updateFile` / `deleteFile` above and stay behind `assertWritableRoot`.
   *
   * This is the read-only-for-the-agent / writable-for-the-human split the
   * drawer needs: the agent may not touch `workspace/`, the human owns it and
   * can edit or delete their own uploads there. Containment is unchanged —
   * `resolveVirtual` still rejects a path that escapes its root.
   */
  public async updateFileAsHuman(
    vpath: string,
    content: string | Blob | ArrayBuffer,
  ): Promise<void> {
    await Bun.write(this.resolveVirtual(vpath), content);
  }

  public async deleteFileAsHuman(vpath: string): Promise<void> {
    await unlink(this.resolveVirtual(vpath));
  }

  /**
   * Atomically write content to a relative path.
   * Uses a temp file + rename. Serializes writes via a queue.
   * Refuses read-only roots.
   */
  public async atomicWrite(vpath: string, content: string): Promise<void> {
    this.assertWritableRoot(vpath, "write");

    return this.serialQueue.enqueue(async () => {
      const realPath = this.resolveVirtual(vpath);
      const dir = dirname(realPath);
      await mkdir(dir, { recursive: true });
      const tmpPath = `${realPath}.tmp.${Date.now()}`;
      await Bun.write(tmpPath, content);
      await rename(tmpPath, realPath);
    });
  }

  // ---------------------------------------------------------------------------
  // Staging
  // ---------------------------------------------------------------------------

  /**
   * Copy files from workspace/ to artifacts/, preserving directory structure.
   * Skips files that already exist in artifacts/.
   */
  public async stageFiles(vpaths: string[]): Promise<{ staged: string[]; skipped: string[]; errors: string[] }> {
    const staged: string[] = [];
    const skipped: string[] = [];
    const errors: string[] = [];

    for (const vpath of vpaths) {
      try {
        const { root, rest } = splitVirtual(vpath);
        if (root !== "workspace") {
          errors.push(`Not a workspace/ path: ${vpath}`);
          continue;
        }

        const artifactVPath = `artifacts/${rest}`;
        const srcReal = this.resolveVirtual(vpath);
        const dstReal = this.resolveVirtual(artifactVPath);
        const srcInfo = await stat(srcReal);

        if (srcInfo.isDirectory()) {
          const entries = await readdir(srcReal, { recursive: true, withFileTypes: true });
          for (const entry of entries) {
            if (!entry.isFile()) continue;
            const entryRel = entry.parentPath.slice(srcReal.length).replace(/^\//, '');
            const entryFile = entryRel ? `${entryRel}/${entry.name}` : entry.name;
            const dstFile = join(dstReal, entryFile);
            const dstVPath = `artifacts/${rest ? rest + '/' : ''}${entryFile}`;

            if (await Bun.file(dstFile).exists()) {
              skipped.push(dstVPath);
            } else {
              await mkdir(dirname(dstFile), { recursive: true });
              await copyFile(join(entry.parentPath, entry.name), dstFile);
              staged.push(dstVPath);
            }
          }
        } else {
          if (await Bun.file(dstReal).exists()) {
            skipped.push(artifactVPath);
          } else {
            await mkdir(dirname(dstReal), { recursive: true });
            await copyFile(srcReal, dstReal);
            staged.push(artifactVPath);
          }
        }
      } catch (err) {
        errors.push(`${vpath}: ${this.sanitizeErrorMessage(err)}`);
      }
    }

    return { staged, skipped, errors };
  }

  // ---------------------------------------------------------------------------
  // Filesystem tree / context
  // ---------------------------------------------------------------------------

  /**
   * Walk one root once, classifying as it goes. NOISE is dropped (and counted),
   * HEAVY is measured but never descended into, everything else is collected.
   */
  private async scanRoot(realPath: string): Promise<ScanResult> {
    const result: ScanResult = {
      files: [], dirs: [], heavy: [], omittedCount: 0, noiseNames: [],
    };

    // .gitignore rules only apply to a real repository: a run root with no
    // `.git` directory has no git semantics to honour, and applying patterns
    // from a stray .gitignore there would hide files the model should see.
    const hasGitDir = await pathExists(join(realPath, ".git"));
    const isIgnored = (rel: string): boolean =>
      hasGitDir && isGitIgnored(realPath, rel, false);

    const noteNoise = (name: string): void => {
      if (!result.noiseNames.includes(name)) result.noiseNames.push(name);
    };
    const visit = async (dir: string, rel: string): Promise<void> => {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }

      for (const entry of entries) {
        const childRel = rel === "" ? entry.name : `${rel}/${entry.name}`;

        if (entry.isDirectory()) {
          const kind = classifyDir(entry.name);
          if (kind === "noise") {
            result.omittedCount++;
            noteNoise(childRel.split("/")[0]);
            continue;
          }
          if (kind === "heavy") {
            const summary = await summarizeDir(join(dir, entry.name));
            result.heavy.push({ rel: childRel, fileCount: summary.fileCount, bytes: summary.bytes });
            result.dirs.push(childRel);
            continue;
          }
          result.dirs.push(childRel);
          await visit(join(dir, entry.name), childRel);
          continue;
        }

        if (!entry.isFile()) continue;
        if (classifyFile(entry.name) === "noise") {
          result.omittedCount++;
          noteNoise(childRel.split("/")[0]);
          continue;
        }
        result.files.push({ rel: childRel, gitIgnored: isIgnored(childRel) });
      }
    };

    await visit(realPath, "");
    return result;
  }

  /**
   * The context-facing tree for one root.
   *
   * Gitignored files are treated as noise here (they stay visible in the UI):
   * a committed `.out/` is still something the model should discover on demand.
   */
  private async buildRootTree(root: VirtualRootName): Promise<RootTree> {
    const realPath = rootFor(root, this.virtualContext);
    const label = `${root}/`;

    let scan: ScanResult;
    try {
      scan = await this.scanRoot(realPath);
    } catch {
      return { text: `${label}\n  (empty)`, scan: null, ignoredTopNames: [] };
    }

    const lines: Array<{ key: string; line: string }> = [];
    let hiddenCount = scan.omittedCount;
    // The omission line names what was hidden, as the tree's only trace of it.
    const hiddenNames: string[] = [...scan.noiseNames];
    for (const file of scan.files) {
      if (file.gitIgnored) {
        hiddenCount++;
        const top = file.rel.split("/")[0];
        if (!hiddenNames.includes(top)) hiddenNames.push(top);
        continue;
      }
      lines.push({ key: file.rel, line: `  ${root}/${file.rel}` });
    }

    for (const heavy of scan.heavy) {
      lines.push({
        key: heavy.rel,
        line: `  ${root}/${heavy.rel}/ (${heavy.fileCount} files, ${formatBytes(heavy.bytes)}) — build output; use read_file/execute_shell to inspect`,
      });
    }

    const body = lines
      .sort((a, b) => a.key.localeCompare(b.key))
      .map(entry => entry.line);

    if (hiddenCount > 0) {
      body.push(omittedLine(hiddenCount, hiddenNames));
    }

    const text = body.length === 0 ? `${label}\n  (empty)` : `${label}\n` + body.join("\n");
    return { text, scan, ignoredTopNames: hiddenNames };
  }

  /**
   * One non-recursive directory level, for the drawer's lazy loading.
   * NOISE is hidden, HEAVY becomes a single synthetic entry.
   */
  public async listTreeLevel(
    root: VirtualRootName,
    rel: string,
    includeIgnored = false,
    includeNoise = false,
  ): Promise<FileEntry[]> {
    const rootDir = await this.realRootOrNull(root);
    if (rootDir === null) return [];
    const dir = resolveWithin(rootDir, rel === "" ? "." : rel);
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return [];
    }

    // A stray .gitignore in a non-repository run root has no git semantics;
    // only honour rules when a real .git directory exists there.
    const honourGitignore = await pathExists(join(rootDir, ".git"));

    const out: FileEntry[] = [];
    for (const entry of entries) {
      const childRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
      const vpath = `${root}/${childRel}`;

      if (entry.isDirectory()) {
        const kind = classifyDir(entry.name);
        if (kind === "noise" && !includeNoise) continue;
        if (kind === "heavy") {
          const summary = await summarizeDir(join(dir, entry.name));
          out.push({
            name: `${childRel}/`,
            vpath: `${vpath}/`,
            id: `${vpath}/`,
            type: "text",
            isDir: true,
            fileCount: summary.fileCount,
            bytes: summary.bytes,
          });
          continue;
        }
        if (!includeIgnored && honourGitignore && isGitIgnored(rootDir, childRel, true)) continue;
        out.push({ name: `${childRel}/`, vpath: `${vpath}/`, id: `${vpath}/`, type: "text", isDir: true });
        continue;
      }

      if (!entry.isFile()) continue;
      if (classifyFile(entry.name) === "noise" && !includeNoise) continue;
      if (!includeIgnored && honourGitignore && isGitIgnored(rootDir, childRel, false)) continue;

      const isImage = /\.(jpg|jpeg|png|gif|webp|svg|bmp)$/i.test(entry.name);
      out.push({
        name: childRel,
        vpath,
        id: vpath,
        type: isImage ? "image" : "text",
      });
    }

    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  private async realRootOrNull(root: VirtualRootName): Promise<string | null> {
    try {
      return resolveWithin(rootFor(root, this.virtualContext), ".");
    } catch {
      return null;
    }
  }

  /**
   * Token-budgeted repository map. Detail is binary-searched down from depth 3
   * so a huge tree still yields a useful, small prompt.
   */
  private buildMap(built: Array<{ root: VirtualRootName; tree: RootTree }>): string {
    const counts = new Map<string, number>();
    const totalByRoot = new Map<VirtualRootName, number>();
    const manifests: string[] = [];
    const heavyLines: string[] = [];
    let omittedCount = 0;
    const omittedNames: string[] = [];

    for (const { root, tree } of built) {
      const scan = tree.scan;
      if (scan === null) continue;

      let total = scan.files.length;
      for (const heavy of scan.heavy) {
        total += heavy.fileCount;
        heavyLines.push(`  ${root}/${heavy.rel}/ (${heavy.fileCount} files, ${formatBytes(heavy.bytes)})`);

        const segments = heavy.rel.split("/");
        for (let i = 1; i <= segments.length; i++) {
          const prefix = segments.slice(0, i).join("/");
          counts.set(`${root}/${prefix}`, (counts.get(`${root}/${prefix}`) ?? 0) + heavy.fileCount);
        }
      }
      totalByRoot.set(root, total);

      for (const file of scan.files) {
        if (file.gitIgnored) {
          omittedCount++;
          const top = file.rel.split("/")[0];
          if (!omittedNames.includes(top)) omittedNames.push(top);
          continue;
        }

        const segments = file.rel.split("/");
        for (let i = 1; i <= segments.length; i++) {
          const prefix = segments.slice(0, i).join("/");
          counts.set(`${root}/${prefix}`, (counts.get(`${root}/${prefix}`) ?? 0) + 1);
        }

        if (isManifest(file.rel) && segments.length <= 3) {
          manifests.push(`  ${root}/${file.rel}`);
        }
      }

      omittedCount += scan.omittedCount;
      for (const name of [...scan.noiseNames, ...tree.ignoredTopNames]) {
        if (!omittedNames.includes(name)) omittedNames.push(name);
      }
    }

    const omitted = omittedCount > 0 ? omittedLine(omittedCount, omittedNames) : null;

    const tail = [
      ...(heavyLines.length > 0 ? ["Build output (collapsed):", ...heavyLines.sort()] : []),
      ...(omitted !== null ? [omitted] : []),
      "Use read_file to read any file and execute_shell (ls, find, grep) to explore further.",
    ];

    // The context map lists top-level directories plus manifests, nothing
    // deeper: `counts` already holds a per-prefix file count for every depth.
    const rootHeaders: string[] = [];
    const dirLines: string[] = [];

    for (const { root } of built) {
      const total = totalByRoot.get(root);
      if (total === undefined) continue;
      rootHeaders.push(`${root}/ (${total} files)`);

      const topDirs = [...counts.keys()]
        .filter(key => key.startsWith(`${root}/`))
        .filter(key => key.slice(root.length + 1).split("/").length === 1)
        .filter(key => (counts.get(key) ?? 0) > 0)
        .sort();
      for (const dir of topDirs) {
        dirLines.push(`  ${dir} (${counts.get(dir)} files)`);
      }
    }

    // Cheap-first ordering: directories, then manifests. A binary search finds
    // the largest prefix that still fits, so the cap is always used in full.
    const entries = [...dirLines, ...manifests.sort()];
    const tailText = tail.join("\n");

    const render = (limit: number): string => {
      const kept = entries.slice(0, limit);
      const dropped = entries.length - kept.length;
      const lines = [
        ...rootHeaders,
        ...kept,
        ...(dropped > 0 ? [`  … ${dropped} directories not listed (token budget)`] : []),
      ];
      return [lines.join("\n"), tailText].join("\n");
    };

    let low = 0;
    let high = entries.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (approxTokensOf(render(mid)) <= CONTEXT_TREE_BUDGET) low = mid;
      else high = mid - 1;
    }

    return render(low);
  }

  public async getContextTree(): Promise<string> {
    const roots = ["workspace", "artifacts"] as const;
    const built = await Promise.all(
      roots.map(async root => ({ root, tree: await this.buildRootTree(root) })),
    );

    let entryCount = 0;
    for (const { tree: rootTree } of built) {
      const scan = rootTree.scan;
      if (scan === null) continue;
      entryCount += scan.files.length;
      for (const heavy of scan.heavy) entryCount += heavy.fileCount;
    }

    const tree = built.map(entry => entry.tree.text).join("\n\n");

    // Small repositories keep the complete listing, byte-for-byte. Only a tree
    // that is large by count OR by rendered size is downgraded to the budgeted
    // map — and even then the omitted line always says what was cut.
    const mapMode =
      entryCount > MAP_FILE_THRESHOLD || approxTokensOf(tree) > MAP_TOKEN_THRESHOLD;
    const treeSection = mapMode ? this.buildMap(built) : tree;

    const installedSkills = this.allowedSkills.join(", ");

    const skillsRule = this.allowedSkills.length === 0
      ? `6. \`skills/\` is **read-only** and is **empty for this run**: none of the skills assigned to this agent is installed. Do NOT attempt to read \`skills/\` — access will be denied. If the task needs a skill, say which one is missing and stop.`
      : `6. \`skills/\` is **read-only** and contains only these skill directories: ${installedSkills}.`;

    const skillsRootBullet = this.allowedSkills.length === 0
      ? `- **skills/** — Read-only, but empty for this run (no assigned skill is installed). Do not read from it.`
      : `- **skills/** — Read-only skill instructions. Installed: ${installedSkills}.`;

    const opening = mapMode
      ? "You operate inside a per-run directory. The map below is a SUMMARY; the repository is larger than the budget. Files not listed still exist — discover them with the tools."
      : "You operate inside a per-run directory. The tree below is **complete as of this turn** — it lists every file that existed when this prompt was built. There are no hidden files, no other directories, and no external sources to check.";

    const rule1 = mapMode
      ? "1. The map above is a **SUMMARY** — files not listed may exist; discover them with the tools."
      : "1. A file not listed in the tree below **does not exist**. Do not reference it, guess its path, or attempt to access it.";

    const treeHeading = mapMode
      ? "## Repository map (large tree — explore with tools)"
      : "## Complete File Tree";

    return `
<filesystem_context>
## Virtual Filesystem
${opening}

**ABSOLUTE RULES — never violated under any circumstance:**
${rule1}
2. Tool paths MUST begin with \`workspace/\`, \`artifacts/\` or \`skills/\`. **execute_shell** takes a required \`cwd\` of \`workspace/\` or \`artifacts/\` (optionally a subdirectory): relative paths in a shell command resolve against that cwd; words starting with those three names always mean the root. Never use absolute paths, \`~\` or \`..\`.
3. Absolute paths (\`/etc\`, \`~\`, \`../\`) are rejected.
4. \`workspace/\` is **read-only** input. Never write to it.
5. \`artifacts/\` is your **write space**. All files you produce go here.
${skillsRule}
7. To look at an image that is NOT already in the conversation, use see_image. read_file cannot read images.
8. Images the user attached to the conversation are already visible to you. Never call see_image on a file you have already been shown.

**If a file you need does not appear in the tree: stop and tell the user. Do not speculate.**

## Tool usage — mandatory rules

| Goal                              | Tool to use       | NEVER use                          |
|-----------------------------------|-------------------|------------------------------------|
| Read a file                       | read_file         | cat, head, tail, grep, shell       |
| Look at an image not already in the conversation (.png .jpg .jpeg .webp .gif) | see_image | read_file, execute_shell, base64 in a text file |
| Create or fully overwrite a file  | write_file        | echo, tee, printf, heredoc, shell  |
| Edit part of an existing file     | apply_diff        | sed, awk, patch, shell             |
| Copy workspace file for editing   | stage_files       | cp via shell                       |
| Build, test, install, git         | execute_shell     | —                                  |

## Roots
- **workspace/** — User-provided input files. Read-only source of truth.
- **artifacts/** — Your working output space. Write all produced files here.
${skillsRootBullet}
- **execute_shell cwd:** \`cwd\` is REQUIRED: \`workspace/\` or \`artifacts/\`, optionally a subdirectory (e.g. \`artifacts/analysis\`). Relative paths resolve against \`cwd\`; words starting with \`workspace/\`, \`artifacts/\` or \`skills/\` always mean that root (write \`./skills/x\` for a local directory named like a root). Never use absolute paths, \`~\` or \`..\` (.. is blocked even inside a root). Only artifacts/ is writable.
- **Shell dialect:** The shell is bash-like Bun Shell: use \`$(...)\` for substitution; no \`&\` background, no \`|&\`, no \`$((...))\`, no loops or \`if\`, no \`\${x:-y}\`. Join commands with \`&&\`, \`||\`, \`;\`. Paths inside script bodies (\`python -c "..."\`, \`node -e "..."\`) are relative to cwd and are not translated — use relative paths there.
- A repository or dataset you clone with execute_shell must land under \`artifacts/\` (e.g. \`git clone <url> artifacts/<name>\`). Anything created outside \`workspace/\`, \`artifacts/\` and \`skills/\` is invisible to read_file and does not appear in the tree below.
- execute_shell can write only inside \`artifacts/\`; workspace/ and skills/ are read-only. The shell guard blocks out-of-root paths, absolute paths, home references and destructive writes outside artifacts/ before execution. Temporary files and tool caches also live under \`artifacts/\`.
- Images are attached to the conversation after a see_image call — the receipt you get back is metadata only, so do not try to read the pixels back out of it.
- **If you can see an image — whether the user attached it or see_image delivered it — read it directly from your context. NEVER write OCR, extraction or image-processing code to read an image you have been given.** execute_shell and Python are for transforming files, not for "reading" them.

## Path format
Paths are relative and start with a root segment.
- Correct:   \`artifacts/report.md\`, \`workspace/input.txt\`, \`skills/pdf-tools/SKILL.md\`
- Incorrect: \`/artifacts/report.md\` ← leading slash, will be rejected
- The only exception: execute_shell paths that do not start with a root name are relative to its \`cwd\` argument.

${treeHeading}
${treeSection}
</filesystem_context>`.trim();
  }

  /** Rough token count of a rendered tree, exported for the tree test. */
  public approxTokensOf(tree: string): number {
    return approxTokensOf(tree);
  }

  // ---------------------------------------------------------------------------
  // Content block generation
  // ---------------------------------------------------------------------------

  async generateContentBlock(
    fileIDs: string[],
    message: ChatCompletionUserMessageParam,
    caps?: ResolvedCapabilities,
  ): Promise<ChatCompletionUserMessageParam> {
    const parts: OutgoingContentPart[] = [];

    for (const fileID of fileIDs) {
      const vpath = fileID;
      const file = this.getFile(vpath);
      const name = vpath.split("/").filter(Boolean).pop() ?? vpath;
      const mime = file.type || "application/octet-stream";
      // Nothing is ever dropped: a file whose bytes could not be inlined still
      // gets a notice saying it exists, where, and why it was not inlined.
      const attachNotice = (reason: string): void => {
        parts.push({ type: "text", text: `[ATTACHED] ${name} — ${vpath} (${mime}) — ${reason}` });
      };

      if (extname(vpath).toLowerCase() === ".pdf") {
        // A PDF is only readable to the model as rendered page images.
        if (caps?.file !== true) {
          attachNotice("PDF not rendered: file input is off for this model");
          continue;
        }

        const loadingTask = getDocument({
          data: new Uint8Array(await file.arrayBuffer()),
          useSystemFonts: true,
          isEvalSupported: false,
        });
        const pdf = await loadingTask.promise;

        try {
          if (pdf.numPages > MAX_PDF_PAGES) {
            throw new Error(
              `PDF ${vpath} has ${pdf.numPages} pages; the maximum supported is ${MAX_PDF_PAGES}.`,
            );
          }

          for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
            const page = await pdf.getPage(pageNumber);
            const viewport = page.getViewport({ scale: 1.5 });
            const canvas = createCanvas(
              Math.ceil(viewport.width),
              Math.ceil(viewport.height),
            );

            try {
              // pdfjs v5 requires the canvas element alongside the context. The
              // project compiles without DOM lib types, so the parameter type is
              // borrowed from pdfjs itself rather than naming a DOM interface.
              type RenderParams = Parameters<typeof page.render>[0];
              await page.render({
                canvas: canvas as unknown as RenderParams["canvas"],
                canvasContext: canvas.getContext("2d") as unknown as RenderParams["canvasContext"],
                viewport,
              }).promise;

              const png = canvas.toBuffer("image/png");
              parts.push({
                type: "image_url",
                image_url: {
                  url: `data:image/png;base64,${png.toString("base64")}`,
                },
              });
            } finally {
              page.cleanup();
              canvas.width = 0;
              canvas.height = 0;
            }
          }
        } finally {
          await pdf.destroy();
        }

        continue;
      }

      if (file.type.startsWith("image/")) {
        if (caps?.image !== true) {
          attachNotice("image not inlined: image input is off for this model");
          continue;
        }

        // Same preparation path as see_image: downscale, normalise the format
        // and sniff the real MIME. Raw upload bytes are not provider-safe.
        const prepared = await prepareImage(
          new Uint8Array(await file.arrayBuffer()),
          file.type,
        );

        if (prepared.ok === false) {
          // One bad attachment must not fail the whole turn.
          parts.push({
            type: "text",
            text: `${vpath}: attachment could not be prepared (${prepared.reason})`,
          });
        } else {
          parts.push({
            type: "image_url",
            image_url: {
              url: `data:${prepared.mime};base64,${Buffer.from(prepared.bytes).toString("base64")}`,
            },
          });
        }
      } else if (file.type.startsWith("audio/")) {
        const ext = extname(vpath).toLowerCase();
        const format: "wav" | "mp3" | null = ext === ".wav" ? "wav" : ext === ".mp3" ? "mp3" : null;
        const bytes = new Uint8Array(await file.arrayBuffer());

        if (caps?.audio !== true) {
          attachNotice("audio not inlined: audio input is off for this model");
        } else if (format === null) {
          attachNotice(`audio not inlined: unsupported format ${ext || "(none)"}`);
        } else if (bytes.byteLength > MAX_INLINE_AUDIO_BYTES) {
          attachNotice("audio not inlined: too large to inline");
        } else {
          parts.push({
            type: "input_audio",
            input_audio: { data: Buffer.from(bytes).toString("base64"), format },
          });
        }
      } else if (file.type.startsWith("video/")) {
        const bytes = new Uint8Array(await file.arrayBuffer());

        if (caps?.video !== true) {
          attachNotice("video not inlined: video input is off for this model");
        } else if (bytes.byteLength > MAX_INLINE_VIDEO_BYTES) {
          attachNotice("video not inlined: too large to inline");
        } else {
          // litellm's Gemini path takes a video_url part with a data: URL; the
          // openai union has no such member, hence PodletContentPart.
          parts.push({
            type: "video_url",
            video_url: { url: `data:${mime};base64,${Buffer.from(bytes).toString("base64")}` },
          });
        }
      } else {
        // Valid UTF-8 text is inlined so small text files stay readable in
        // context. Anything else becomes a notice: the bytes are already in the
        // workspace verbatim, so the model can read or inspect it itself.
        const bytes = new Uint8Array(await file.arrayBuffer());
        let text: string | null = null;
        try {
          text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        } catch {
          text = null;
        }

        if (text !== null) {
          parts.push({ type: "text", text });
        } else {
          // The model cannot see these bytes natively and the gateway does not
          // parse them, so tell it the file exists and where. The bytes are
          // already in the workspace verbatim: its tools can read them.
          attachNotice("not inlined");
        }
      }
    }

    const initContent = Array.isArray(message.content)
      ? message.content
      : [{ type: 'text' as const, text: message.content as string }];

    // The widened audio/video parts are a superset of what openai's union names.
    return {
      role: 'user',
      content: [...parts, ...initContent] as unknown as ChatCompletionContentPart[],
    };
  }

  // ---------------------------------------------------------------------------
  // Cleanup / export
  // ---------------------------------------------------------------------------

  async deleteFolder(runid: string) {
    // Some directories may be read-only (older runs, shell-created); unlock
    // them so the recursive removal cannot fail with EACCES.
    await makeTreeRemovable(runRootPath(this.rootDir, runid));
    await rm(runRootPath(this.rootDir, runid), { recursive: true, force: true });
    // Legacy layout from before the run-root refactor.
    await makeTreeRemovable(join(this.rootDir, "artifacts", runid));
    await rm(join(this.rootDir, "artifacts", runid), { recursive: true, force: true });
  }

  /**
   * Stream a directory as a ZIP archive, in constant memory.
   *
   * fflate's streaming `Zip` is driven from the ReadableStream's `pull`: one
   * file chunk is read and deflated per pull, so peak memory is one chunk
   * regardless of file or archive size, and no whole-file read ever blocks the
   * event loop. A read or deflate error destroys the stream with that error, so
   * the client sees a failed download instead of a plausible-looking truncated
   * archive.
   */
  public async streamFolderAsZip(vpath: string): Promise<Response> {
    const realPath = this.resolveVirtual(vpath);
    const info = await stat(realPath);
    if (!info.isDirectory()) throw new Error('Not a directory');

    const entries = await readdir(realPath, { recursive: true, withFileTypes: true });
    const filePaths = entries
      .filter(entry => entry.isFile())
      .map(entry => {
        const relative = entry.parentPath.slice(realPath.length).replace(/^\//, '');
        return relative ? `${relative}/${entry.name}` : entry.name;
      })
      .sort();

    const CHUNK = 1024 * 1024;
    // One cursor per open entry. The object is only created once the handle is
    // open, so every field below is non-null whenever the reader itself is: the
    // null check on `reader` is the only guard the pull loop needs.
    interface EntryReader {
      readonly handle: Awaited<ReturnType<typeof open>>;
      readonly deflate: fflate.ZipDeflate;
      readonly buffer: Buffer;
      readonly path: string;
      readonly size: number;
      position: number;
    }

    let zip: fflate.Zip | null = null;
    let reader: EntryReader | null = null;
    let index = 0;
    let finished = false;
    let failed = false;

    const archive = new ReadableStream<Uint8Array>({
      start(controller) {
        zip = new fflate.Zip((err, chunk, final) => {
          if (err) {
            failed = true;
            controller.error(err);
            return;
          }
          controller.enqueue(chunk);
          if (final) controller.close();
        });
      },

      async pull(controller) {
        const archiveWriter = zip;
        if (finished || failed || archiveWriter === null) return;
        try {
          while (!failed && (controller.desiredSize === null || controller.desiredSize > 0)) {
            let entry = reader;
            if (entry === null) {
              if (index >= filePaths.length) {
                finished = true;
                archiveWriter.end();
                return;
              }
              const filePath = filePaths[index];
              // The entry comes from readdir under realPath, but the lexical and
              // symlink containment checks are re-run anyway.
              const abs = resolveWithin(realPath, filePath);
              const info = await stat(abs);
              if (!info.isFile()) throw new Error(`Not a file: ${filePath}`);
              const deflate = new fflate.ZipDeflate(filePath, { level: 6 });
              archiveWriter.add(deflate);
              entry = {
                handle: await open(abs, 'r'),
                deflate,
                // At most one chunk: an empty file still gets a 1-byte buffer
                // so the read loop never allocates a zero-length Buffer.
                buffer: Buffer.alloc(Math.min(CHUNK, Math.max(info.size, 1))),
                path: filePath,
                size: info.size,
                position: 0,
              };
              reader = entry;
            }

            if (entry.position >= entry.size) {
              await entry.handle.close();
              reader = null;
              entry.deflate.push(new Uint8Array(0), true);
              index++;
              continue;
            }

            const want = Math.min(entry.buffer.byteLength, entry.size - entry.position);
            const read = await entry.handle.read(entry.buffer, 0, want, entry.position);
            if (read.bytesRead <= 0) {
              throw new Error(`Short read on ${entry.path}: expected ${entry.size} bytes, stopped at ${entry.position}`);
            }
            entry.position += read.bytesRead;
            entry.deflate.push(
              new Uint8Array(entry.buffer.buffer, entry.buffer.byteOffset, read.bytesRead),
              false,
            );
          }
        } catch (err) {
          failed = true;
          controller.error(err);
        }
      },

      cancel() {
        finished = true;
        const openEntry = reader;
        reader = null;
        openEntry?.handle.close().catch(() => { });
      },
    });

    const folderName = vpath.split('/').filter(Boolean).pop() || 'folder';

    return new Response(archive, {
      headers: {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="${folderName}.zip"`,
        // Deliberately no Content-Length: the archive size is unknown until it
        // has been written.
        'Cache-Control': 'no-store',
      },
    });
  }
}