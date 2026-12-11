import { mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { ChatCompletionTool, ChatCompletionToolMessageParam } from 'openai/resources/chat/completions';
import type { SeeImageReceipt } from '@podlet/types';
import { VirtualFileSystem, resolveWithin } from '../../system/sandbox';
import { prepareImage, normaliseMime, type PreparedImage } from '../../system/vision';
import { visionCache } from '../../system/vision-cache';
import { probeLandlock, type LandlockStatus } from '../../system/landlock';
import { checkShellCommand } from '../../system/shell_guard';
import { generationModels } from '../../system/capabilities';
// Type-only: importing the container value here would create a runtime cycle
// (runtime -> routes -> tools -> runtime).
import type AppContainer from '../../runtime';

interface ITool {
  name: string;
  definition: ChatCompletionTool;
  execute(args: Record<string, unknown>): Promise<unknown>;
  setVfs?(vfs: VirtualFileSystem): void;
  setContainer?(container: AppContainer): void;
}

// Extensions that read_file refuses. Binary content is unreadable as text and
// would only waste context, so it is rejected with a pointer to the right tool.
const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.tiff', '.avif',
  '.pdf', '.woff', '.woff2', '.ttf', '.eot', '.otf',
  '.mp4', '.mp3', '.wav', '.ogg', '.zip', '.tar', '.gz', '.bin', '.exe',
]);

// Extensions actually decoded by see_image
const IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

// ---------------------------------------------------------------------------
// ReadFileTool
// ---------------------------------------------------------------------------

class ReadFileTool implements ITool {
  readonly name = 'read_file';
  private vfs?: VirtualFileSystem;

  readonly definition: ChatCompletionTool = {
    type: 'function',
    function: {
      name: 'read_file',
      description: [
        'ALWAYS use this tool to read file contents.',
        'NEVER use cat, head, tail, grep, or any shell command to read files — use this tool instead.',
        '',
        'Reads one or more files in parallel.',
        'Returns a JSON object mapping each relative path to its text content.',
        'DO NOT use for binary/media files — use see_image to view an image.',
      ].join('\n'),
      parameters: {
        type: 'object',
        properties: {
          paths: {
            type: 'array',
            description: 'One or more relative file paths to read (e.g. workspace/src/main.ts, artifacts/out/report.md)',
            items: { type: 'string' },
            minItems: 1,
          },
        },
        required: ['paths'],
      },
    },
  };

  setVfs(vfs: VirtualFileSystem) { this.vfs = vfs; }

  async execute(args: Record<string, unknown>): Promise<Record<string, string>> {
    const paths = args.paths as string[] | undefined;
    if (!paths || paths.length === 0) throw new Error('Missing required argument: paths');
    if (!this.vfs) throw new Error('VirtualFileSystem not initialized');

    const entries = await Promise.all(
      paths.map(async (p): Promise<[string, string]> => {
        const ext = p.slice(p.lastIndexOf('.')).toLowerCase();
        if (IMAGE_MIME_BY_EXT[ext]) {
          return [p, `error: cannot read binary file "${p}" (${ext}) — use see_image to view it`];
        }
        if (BINARY_EXTENSIONS.has(ext)) {
          return [p, `error: cannot read binary file "${p}" (${ext})`];
        }
        try {
          const realPath = this.vfs!.resolveVirtual(p);
          const file = Bun.file(realPath);
          if (!(await file.exists())) return [p, `error: file not found`];
          return [p, await file.text()];
        } catch (err) {
          return [p, `error: ${this.vfs!.sanitizeErrorMessage(err)}`];
        }
      })
    );

    return Object.fromEntries(entries);
  }
}

// ---------------------------------------------------------------------------
// ShellTool
// ---------------------------------------------------------------------------

export interface ShellExecutionResult {
  success: boolean;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  duration: number;
  warning?: string;
  /** Set when the guard refused the command. It never ran, so nothing was read or written. */
  blocked?: { rule: string };
  /** What the command was actually confined by. Absent when no command ran. */
  confinement?: ShellConfinement;
}

// What the command was actually confined by. `mode: 'none'` is a real warning:
// the command ran with the gateway's full filesystem rights. `mode: 'unknown'`
// means the launcher never reported a verdict, so no claim is made either way.
export interface ShellConfinement {
  mode: 'landlock' | 'none' | 'unknown';
  abi?: number;
  reason?: string;
}

const JAIL_STATUS_PREFIX = '[podlet-jail] ';

// Landlock cannot be applied in-process: it is per-process and irreversible,
// so the gateway would jail itself. The command therefore runs under a
// throwaway launcher that confines itself and then execs the command.
const JAIL_LAUNCHER = join(import.meta.dir, '..', '..', 'system', 'jail_launcher.ts');

function confinementNote(confinement: ShellConfinement | undefined): string | undefined {
  if (!confinement || confinement.mode === 'landlock') return undefined;
  if (confinement.mode === 'unknown') {
    return `CONFINEMENT UNCONFIRMED — the jail launcher never reported whether Landlock was applied (${confinement.reason ?? 'no status line'}). Do not assume this command's writes were confined to artifacts/.`;
  }
  return `CONFINEMENT INACTIVE — this command ran WITHOUT filesystem write restrictions (${confinement.reason ?? 'unknown reason'}). It could write anywhere on the host, not just artifacts/. Treat any files it reported writing as untrusted and prefer artifacts/.`;
}

/**
 * Split the launcher's status line out of the captured stderr.
 *
 * `mode: 'landlock'` is only ever claimed for a status line that positively
 * reports `applied: true`. A launcher that dies before printing, or prints
 * something unreadable, yields `unknown` — reporting it as confined would be a
 * guess, and a guess here is exactly the wrong direction.
 */
function extractConfinement(stderr: string): { stderr: string; confinement: ShellConfinement } {
  const kept: string[] = [];
  let confinement: ShellConfinement | null = null;

  for (const line of stderr.split('\n')) {
    if (!line.startsWith(JAIL_STATUS_PREFIX)) {
      kept.push(line);
      continue;
    }
    try {
      const status = JSON.parse(line.slice(JAIL_STATUS_PREFIX.length)) as LandlockStatus;
      confinement = status.applied
        ? { mode: 'landlock', abi: status.abi }
        : { mode: 'none', reason: status.message };
    } catch {
      confinement = { mode: 'unknown', reason: 'jail status line was unreadable' };
    }
  }

  if (confinement === null) {
    confinement = {
      mode: 'unknown',
      reason: `the jail launcher printed no "${JAIL_STATUS_PREFIX.trim()}" status line, so it may have exited before the ruleset took effect`,
    };
  }

  return { stderr: kept.join('\n'), confinement };
}

// The run root's cwd holds exactly these children. Anything else that appears
// there was created by a shell command and is invisible to every other tool.
const VISIBLE_RUN_ROOT_ENTRIES = new Set(['workspace', 'artifacts', 'skills']);

async function listRunRootEntries(runRoot: string): Promise<Set<string> | null> {
  try {
    const entries = await readdir(runRoot, { withFileTypes: true });
    return new Set(entries.map(entry => entry.name));
  } catch {
    return null;
  }
}

class ShellTool implements ITool {
  readonly name = 'execute_shell';

  readonly definition: ChatCompletionTool = {
    type: 'function',
    function: {
      name: 'execute_shell',
      description: [
        'Execute a shell command for builds, tests, installs, git operations, and other executable tasks.',
        'NEVER use this to read or write files — use read_file, write_file, and apply_diff instead.',
        'NEVER use cat, echo, tee, sed, awk, patch, or similar to handle file content.',
        '',
        'RULES:',
        '- The cwd is your run root: `cat workspace/foo` and `cat artifacts/foo` both just work',
        '- All paths are relative to the run root and start with workspace/, artifacts/ or skills/',
        '- Absolute paths (/tmp, /etc, ~) are rejected',
        '- Shell output may leak real filesystem paths — always continue using relative paths in follow-up tool calls',
        '- Only workspace/, artifacts/ and skills/ are visible to the other tools. A bare `git clone <url>` creates a directory in the run root that NO tool can read — clone into artifacts/ instead (e.g. `git clone <url> artifacts/<name>`, or pass working_directory: "artifacts").',
        '- Anything created outside those three directories is invisible and does not appear in the file tree.',
        '- Writes are confined to artifacts/ and a per-run scratch directory by the Landlock jail.',
        '- If Landlock is unavailable on this host the command is refused: it never runs. There is no unconfined execution.',
        '- Reading provider credentials from the environment, dumping the environment, and reading outside the run directory are blocked before execution and fail with a "Blocked:" message. Do not retry them or try to work around them.',
        '',
        'NOT FOR: long-running servers, interactive commands (vim/ssh), watch modes, background processes.',
        'Timeout: default 30s, max 300s.',
      ].join('\n'),
      parameters: {
        type: 'object',
        properties: {
          command: {
            type: 'string',
            description: 'Shell command to execute with bash -c',
          },
          working_directory: {
            type: 'string',
            description: 'Optional directory inside the run root to run in (e.g. artifacts). Defaults to the run root.',
          },
          timeout: {
            type: 'number',
            description: 'Timeout in seconds. Default: 30, Min: 1, Max: 300.',
            minimum: 1,
            maximum: 300,
          },
        },
        required: ['command'],
      },
    },
  };

  private vfs?: VirtualFileSystem;
  setVfs(vfs: VirtualFileSystem) { this.vfs = vfs; }

  async execute(args: Record<string, any>): Promise<ShellExecutionResult> {
    const { command, working_directory, timeout = 30 } = args;
    const startTime = Date.now();
    let timedOut = false;

    try {
      const runRoot = this.vfs?.runRoot;
      if (!runRoot) throw new Error('VirtualFileSystem not initialized');

      // Best-effort deny-list (see shell_guard.ts): blocks the obvious env-dump
      // and out-of-root attempts with an actionable message instead of letting
      // the spawn fail with an opaque EACCES.
      const violation = checkShellCommand(String(command ?? ''), { runRoot });
      if (violation) {
        // The guard rejects before the spawn, so nothing ran. Report that
        // plainly: claiming a confinement mode here would describe a command
        // that never executed.
        return {
          success: false,
          stdout: '',
          stderr: `${violation.message}\n\n[This command was blocked by the shell guard before execution — it never ran, so it neither read nor wrote anything.]`,
          exitCode: null,
          timedOut: false,
          duration: Date.now() - startTime,
          blocked: { rule: violation.rule },
        };
      }

      // Fail closed. The jail is the only thing that keeps a command's writes
      // inside artifacts/, so without it there is no sandbox to run in — and
      // running unconfined anyway would give the shell rights the caller was
      // promised it would never have. Refuse instead of substituting a weaker
      // execution.
      const probe = probeLandlock();
      if (!probe.applied) {
        return {
          success: false,
          stdout: '',
          stderr: 'execute_shell refused: Landlock jail unavailable on this host (kernel/seccomp). No unconfined execution.',
          exitCode: null,
          timedOut: false,
          duration: Date.now() - startTime,
        };
      }

      const cwd = typeof working_directory === 'string' && working_directory.trim() !== ''
        ? resolveWithin(runRoot, working_directory)
        : runRoot;

      // Jail-local scratch space. Created here too, not only in
      // ensureRunRoot(), because tests and older run dirs predate these dirs
      // and a missing TMPDIR target breaks every tool that needs a temp file.
      const jailTmp = join(runRoot, '.tmp');
      const jailCache = join(runRoot, '.cache');
      await mkdir(jailTmp, { recursive: true, mode: 0o700 });
      await mkdir(jailCache, { recursive: true, mode: 0o700 });

      const before = await listRunRootEntries(runRoot);

      // artifacts/ plus the two hidden scratch dirs are writable; workspace/ and
      // skills/ stay read-only input. The device files get WRITE_FILE only.
      const jailSpec = JSON.stringify({
        writableDirs: [join(runRoot, 'artifacts'), jailTmp, jailCache],
        writableFiles: ['/dev/null', '/dev/tty', '/dev/stdout', '/dev/stderr'],
      });

      const spawnArgv = [process.execPath, JAIL_LAUNCHER, jailSpec, '--', 'bash', '-c', command];
      const proc = Bun.spawn(spawnArgv, {
        cwd,
        stdout: 'pipe',
        stderr: 'pipe',
        env: {
          // Everything else is passed through unchanged — several tools need the
          // real environment (API keys, tokens, locale) to work at all.
          ...process.env,
          PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
          DEBIAN_FRONTEND: 'noninteractive',

          // Redirect every temp and cache location the common toolchains use
          // into the two jail-local dirs, which are inside the writable set.
          TMPDIR: jailTmp,
          TMP: jailTmp,
          TEMP: jailTmp,
          XDG_CACHE_HOME: jailCache,
          BUN_TMPDIR: jailTmp,
          BUN_INSTALL_CACHE_DIR: join(jailCache, 'bun'),
          npm_config_cache: join(jailCache, 'npm'),
          UV_CACHE_DIR: join(jailCache, 'uv'),
          // uv writes tool environments (and their .tmp dirs) outside
          // UV_CACHE_DIR; without this, `uvx` still dies on ~/.local/share/uv.
          UV_TOOL_DIR: join(jailCache, 'uv', 'tools'),
          PIP_CACHE_DIR: join(jailCache, 'pip'),

          // HOME is deliberately NOT redirected. Changing it breaks git config,
          // ssh keys and credential helpers, and several tools ignore the
          // cache variables above and write to HOME anyway. HOME is outside the
          // jail's writable set, so those writes are DENIED — that is intended.
        },
      });

      const killTimer = setTimeout(() => { timedOut = true; proc.kill(); }, timeout * 1000);

      const [stdout, rawStderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text().catch(() => ''),
        new Response(proc.stderr).text().catch(() => ''),
        proc.exited,
      ]);

      const { stderr, confinement } = extractConfinement(rawStderr);

      clearTimeout(killTimer);
      const duration = Date.now() - startTime;

      const after = await listRunRootEntries(runRoot);
      const createdOutsideRoots = before !== null && after !== null
        ? [...after].filter(name => !before.has(name) && !VISIBLE_RUN_ROOT_ENTRIES.has(name))
        : [];
      const warning = createdOutsideRoots.length > 0
        ? `Files were created outside the visible roots: ${createdOutsideRoots.join(', ')}. Those paths are invisible to read_file/write_file/apply_diff and do not appear in the file tree. Anything you produce must live under artifacts/ — re-run with working_directory: "artifacts", or move the output there with the shell.`
        : undefined;

      if (timedOut) {
        return {
          success: false,
          stdout,
          stderr: stderr + `\n\n[Command timed out after ${timeout}s and was terminated]`,
          exitCode: null,
          timedOut: true,
          duration,
          ...(warning ? { warning } : {}),
          confinement,
        };
      }

      return {
        success: exitCode === 0,
        stdout,
        stderr,
        exitCode,
        timedOut: false,
        duration,
        ...(warning ? { warning } : {}),
        confinement,
      };
    } catch (error) {
      return {
        success: false, stdout: '',
        stderr: error instanceof Error ? error.message : String(error),
        exitCode: null, timedOut, duration: Date.now() - startTime,
      };
    }
  }
}

// The model reads the tool result, so an unusual confinement state has to be
// spelled out in the text — a JSON field alone is too easy to overlook.
function withConfinementNote(result: ShellExecutionResult): ShellExecutionResult {
  const note = confinementNote(result.confinement);
  if (!note) return result;
  return {
    ...result,
    stderr: result.stderr ? `${result.stderr}\n\n[${note}]` : `[${note}]`,
    warning: result.warning ? `${result.warning} ${note}` : note,
  };
}

// ---------------------------------------------------------------------------
// WriteFileTool
// ---------------------------------------------------------------------------

class WriteFileTool implements ITool {
  readonly name = 'write_file';
  private vfs?: VirtualFileSystem;

  readonly definition: ChatCompletionTool = {
    type: 'function',
    function: {
      name: 'write_file',
      description: [
        'ALWAYS use this tool to create new files or completely overwrite existing ones.',
        'NEVER use echo, tee, printf, heredoc, or any shell command to write file content.',
        '',
        'Only writes to artifacts/ — workspace/ and skills/ are read-only.',
        'For small targeted edits to existing files, use apply_diff instead (more token-efficient).',
      ].join('\n'),
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Relative path under artifacts/ (e.g. artifacts/src/main.ts). No leading slash.',
          },
          content: {
            type: 'string',
            description: 'Complete file content to write.',
          },
        },
        required: ['path', 'content'],
      },
    },
  };

  constructor(vfs?: VirtualFileSystem) { this.vfs = vfs; }
  setVfs(vfs: VirtualFileSystem) { this.vfs = vfs; }

  async execute(args: Record<string, unknown>): Promise<{ success: boolean; path: string; bytes: number; error?: string }> {
    if (!this.vfs) return { success: false, path: '', bytes: 0, error: 'VirtualFileSystem not initialized' };

    const path = args.path as string | undefined;
    const content = args.content as string | undefined;

    if (!path || content === undefined) {
      return { success: false, path: path ?? '', bytes: 0, error: 'Missing required arguments: path and content' };
    }

    const ext = path.slice(path.lastIndexOf('.')).toLowerCase();
    if (BINARY_EXTENSIONS.has(ext)) {
      return { success: false, path, bytes: 0, error: `Cannot write binary file (${ext}). Use execute_shell for binary operations.` };
    }

    if (content.length > 100_000) {
      return { success: false, path, bytes: 0, error: `Content too large (${content.length} chars, max 100,000). Use apply_diff for targeted edits or execute_shell for large files.` };
    }

    try {
      await this.vfs.atomicWrite(path, content);
      // Return the original virtual path, not any resolved real path
      return { success: true, path, bytes: Buffer.byteLength(content) };
    } catch (err) {
      return { success: false, path, bytes: 0, error: this.vfs.sanitizeErrorMessage(err) };
    }
  }
}

// ---------------------------------------------------------------------------
// ApplyDiffTool
// ---------------------------------------------------------------------------

interface DiffOperation { search: string; replace: string; }

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

class ApplyDiffTool implements ITool {
  readonly name = 'apply_diff';
  private vfs?: VirtualFileSystem;

  readonly definition: ChatCompletionTool = {
    type: 'function',
    function: {
      name: 'apply_diff',
      description: [
        'ALWAYS use this tool to make targeted edits to existing files.',
        'NEVER use sed, awk, patch, or shell commands to edit file content.',
        '',
        'More token-efficient than write_file for small changes.',
        'Finds exact text matches and replaces them sequentially.',
        'Include 3+ surrounding context lines in "search" to guarantee a unique match.',
        'Only works on artifacts/ files.',
      ].join('\n'),
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Relative path under artifacts/ (e.g. artifacts/src/main.ts).',
          },
          diffs: {
            type: 'array',
            description: 'List of search-and-replace operations applied sequentially.',
            items: {
              type: 'object',
              properties: {
                search: {
                  type: 'string',
                  description: 'Exact text to find in the file. Include 3+ surrounding context lines for a unique match.',
                },
                replace: {
                  type: 'string',
                  description: 'Replacement text.',
                },
              },
              required: ['search', 'replace'],
            },
            minItems: 1,
          },
        },
        required: ['path', 'diffs'],
      },
    },
  };

  constructor(vfs?: VirtualFileSystem) { this.vfs = vfs; }
  setVfs(vfs: VirtualFileSystem) { this.vfs = vfs; }

  async execute(args: Record<string, unknown>): Promise<{ success: boolean; path: string; changes: number; errors: string[] }> {
    if (!this.vfs) return { success: false, path: '', changes: 0, errors: ['VirtualFileSystem not initialized'] };

    const path = args.path as string | undefined;
    const diffs = args.diffs as DiffOperation[] | undefined;

    if (!path || !diffs || diffs.length === 0) {
      return { success: false, path: path ?? '', changes: 0, errors: ['Missing required arguments: path and diffs'] };
    }

    try {
      const content = await this.vfs.readFileTextByVPath(path);
      let result = content;
      const errors: string[] = [];
      let changes = 0;

      for (let i = 0; i < diffs.length; i++) {
        const { search, replace } = diffs[i];
        const count = (result.match(new RegExp(escapeRegex(search), 'g')) || []).length;

        if (count === 0) {
          errors.push(`Diff ${i + 1}: Search text not found. Verify the exact text exists in the file.`);
          continue;
        }
        if (count > 1) {
          errors.push(`Diff ${i + 1}: Ambiguous — found ${count} occurrences. Add more surrounding context lines for a unique match.`);
          continue;
        }

        result = result.replace(search, replace);
        changes++;
      }

      if (changes > 0) await this.vfs.atomicWrite(path, result);
      // Return the original virtual path
      return { success: errors.length === 0, path, changes, errors };
    } catch (err) {
      return { success: false, path: path ?? '', changes: 0, errors: [this.vfs.sanitizeErrorMessage(err)] };
    }
  }
}

// ---------------------------------------------------------------------------
// StageFilesTool
// ---------------------------------------------------------------------------

class StageFilesTool implements ITool {
  readonly name = 'stage_files';
  private vfs?: VirtualFileSystem;

  readonly definition: ChatCompletionTool = {
    type: 'function',
    function: {
      name: 'stage_files',
      description: [
        'Copy files from read-only workspace/ to writable artifacts/, preserving directory structure.',
        'ALWAYS call this before editing any workspace/ file — it creates the editable copy you can then modify with write_file or apply_diff.',
        'Files already staged in artifacts/ are skipped safely.',
        'Accepts individual files or entire directories.',
      ].join('\n'),
      parameters: {
        type: 'object',
        properties: {
          paths: {
            type: 'array',
            description: 'workspace/ paths to copy to artifacts/ (files or directories)',
            items: {
              type: 'string',
              description: 'e.g. workspace/src/components/App.tsx or workspace/src/',
            },
            minItems: 1,
          },
        },
        required: ['paths'],
      },
    },
  };

  constructor(vfs?: VirtualFileSystem) { this.vfs = vfs; }
  setVfs(vfs: VirtualFileSystem) { this.vfs = vfs; }

  async execute(args: Record<string, unknown>): Promise<{ staged: string[]; skipped: string[]; errors: string[] }> {
    if (!this.vfs) return { staged: [], skipped: [], errors: ['VirtualFileSystem not initialized'] };
    const paths = args.paths as string[] | undefined;
    if (!paths || paths.length === 0) return { staged: [], skipped: [], errors: ['Missing required argument: paths'] };
    return this.vfs.stageFiles(paths);
  }
}

// ---------------------------------------------------------------------------
// SeeImageTool
// ---------------------------------------------------------------------------

class SeeImageTool implements ITool {
  readonly name = 'see_image';
  private vfs?: VirtualFileSystem;

  readonly definition: ChatCompletionTool = {
    type: 'function',
    function: {
      name: 'see_image',
      description: [
        'Use this tool to look at an image (.png .jpg .jpeg .webp .gif) in workspace/ or artifacts/ that is NOT already in the conversation.',
        'NEVER use read_file or execute_shell for images — read_file refuses binary files and shell output is text.',
        '',
        'The images are attached to the conversation; you will see them after this call returns.',
        '',
        'Do NOT call this on an image the user attached to the conversation — you can already see it.',
        'Once this returns, the image is in your context: read it directly. Do not write OCR or extraction code to read it.',
      ].join('\n'),
      parameters: {
        type: 'object',
        properties: {
          paths: {
            type: 'array',
            description: 'One or more relative image paths to look at (e.g. workspace/screenshots/home.png, artifacts/out/chart.jpg)',
            items: { type: 'string' },
            minItems: 1,
            maxItems: 4,
          },
        },
        required: ['paths'],
      },
    },
  };

  constructor(vfs?: VirtualFileSystem) { this.vfs = vfs; }
  setVfs(vfs: VirtualFileSystem) { this.vfs = vfs; }

  async execute(
    args: Record<string, unknown>
  ): Promise<{ ok: boolean; images: SeeImageReceipt[]; errors: string[]; note?: string }> {
    const paths = args.paths as string[] | undefined;
    if (!paths || paths.length === 0) throw new Error('Missing required argument: paths');
    if (!this.vfs) return { ok: false, images: [], errors: ['VirtualFileSystem not initialized'] };

    const images: SeeImageReceipt[] = [];
    const errors: string[] = [];

    await Promise.all(
      paths.map(async (p): Promise<void> => {
        try {
          const realPath = this.vfs!.resolveVirtual(p);
          const file = Bun.file(realPath);
          if (!(await file.exists())) {
            errors.push(`${p}: file not found`);
            return;
          }

          const ext = p.slice(p.lastIndexOf('.')).toLowerCase();
          const mime = IMAGE_MIME_BY_EXT[ext];
          if (!mime) {
            errors.push(`${p}: unsupported image type "${ext.replace(/^\./, '')}" (supported: png, jpg, jpeg, webp, gif)`);
            return;
          }

          const sourceBytes = new Uint8Array(await file.arrayBuffer());
          const prepared = await prepareImage(sourceBytes, normaliseMime(mime));

          if ('ok' in prepared && (prepared as { ok: false }).ok === false) {
            errors.push(`${p}: ${(prepared as { reason: string }).reason}`);
            return;
          }

          const image = prepared as PreparedImage;

          // Cache the prepared bytes so the first hydration after this call is
          // a hit with no file I/O and no decoding.
          const b64 = Buffer.from(image.bytes).toString('base64');
          visionCache.set(image.sha, {
            b64,
            mime: image.mime,
            width: image.width,
            height: image.height,
            bytes: image.bytes.byteLength,
          });

          const stat = await file.stat();

          images.push({
            vpath: p,
            id: p,
            sha: image.sha,
            source: {
              mime,
              width: image.sourceWidth,
              height: image.sourceHeight,
              bytes: sourceBytes.byteLength,
              mtime_ms: stat.mtime.getTime(),
            },
            rendered: {
              mime: image.mime,
              width: image.width,
              height: image.height,
              bytes: image.bytes.byteLength,
              format: image.mime === 'image/jpeg' ? 'jpeg' : 'png',
            },
            tokens_est: image.tokensEst,
            dropped_from_context: false,
          });
        } catch (err) {
          errors.push(`${p}: ` + this.vfs!.sanitizeErrorMessage(err));
        }
      })
    );

    return {
      ok: images.length > 0,
      images,
      errors,
      ...(images.length > 0
        ? { note: 'These images are now in your context. Read them directly — do not write OCR or extraction code to read them.' }
        : {}),
    };
  }
}

// ---------------------------------------------------------------------------
// Generation tools (image / speech / video via the Python /generate route)
// ---------------------------------------------------------------------------

export type GenerationKind = 'image' | 'speech' | 'video';

/** Which generation kinds the configured models can serve. */
export interface GenerationFlags {
  image: boolean;
  speech: boolean;
  video: boolean;
}

/** Result shape the model sees for a successful generation. */
interface GenerationToolResult {
  ok: true;
  path: string;
  mime: string;
  bytes: number;
  model: string;
  artifacts: Array<{ path: string; mime: string }>;
}

interface GenerationResponseOk {
  ok: true;
  kind: string;
  model: string;
  mime: string;
  format: string;
  b64: string;
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

/**
 * Shared body for the three generation tools: they differ only in `kind`, the
 * tool schema and which optional arguments they forward. Everything else —
 * model resolution, the POST, decoding and the VFS write — is identical, so it
 * lives here once.
 */
abstract class GenerationTool implements ITool {
  abstract readonly name: string;
  abstract readonly definition: ChatCompletionTool;
  protected abstract readonly kind: GenerationKind;

  private vfs?: VirtualFileSystem;
  private container?: AppContainer;

  setVfs(vfs: VirtualFileSystem) { this.vfs = vfs; }
  setContainer(container: AppContainer) { this.container = container; }

  /** Kind-specific optional body fields (voice / size / seconds). */
  protected abstract extraBody(args: Record<string, unknown>): Record<string, unknown>;

  async execute(args: Record<string, unknown>): Promise<GenerationToolResult> {
    if (!this.vfs) throw new Error('VirtualFileSystem not initialized');
    const container = this.container;
    if (!container) throw new Error('AppContainer not initialized');

    const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
    if (prompt === '') throw new Error('Missing required argument: prompt');

    // Which models can serve this kind is a capability question, not a
    // configured-list question: ask the same registry the UI reads.
    const available = await generationModels(container, this.kind);
    const requested = optionalString(args, 'model') ?? null;
    if (requested !== null && !available.includes(requested)) {
      throw new Error(`model "${requested}" is not configured for ${this.kind} generation`);
    }

    const modelName = requested ?? available[0];
    if (!modelName) {
      throw new Error(`no configured model supports ${this.kind} generation`);
    }

    const config = container.modelManager.load(modelName);
    if (!config) throw new Error(`model "${modelName}" is not configured`);

    const body = {
      kind: this.kind,
      provider: config.provider,
      model: config.model,
      configpath: container.initConfig.podletDir,
      api_key_name: config.api_key_name,
      base_url: config.base_url,
      prompt,
      ...this.extraBody(args),
    };

    const baseUrl = (container.initConfig.llmApiUrl ?? '').replace(/\/$/, '');
    const response = await fetch(`${baseUrl}/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    const payload = await response.json() as GenerationResponseOk | { ok: false; error?: string };

    if (!response.ok || payload.ok !== true) {
      const reason = 'error' in payload && typeof payload.error === 'string'
        ? payload.error
        : `HTTP ${response.status}`;
      throw new Error(`Generation failed: ${reason}`);
    }

    const bytes = Buffer.from(payload.b64, 'base64');
    // The service reports the container format it actually produced, which is
    // the only reliable source for the extension.
    const ext = payload.format || this.kind;
    const target = optionalString(args, 'path') ?? `artifacts/generated/${this.kind}-${Date.now()}.${ext}`;

    await this.vfs.updateFile(
      target,
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
    );

    return {
      ok: true,
      path: target,
      mime: payload.mime,
      bytes: bytes.byteLength,
      model: payload.model,
      artifacts: [{ path: target, mime: payload.mime }],
    };
  }
}

class GenerateImageTool extends GenerationTool {
  readonly name = 'generate_image';
  protected readonly kind = 'image' as const;

  readonly definition: ChatCompletionTool = {
    type: 'function',
    function: {
      name: 'generate_image',
      description: [
        'Generate an image from a text prompt with a configured image model.',
        'Use when the user asks for a picture, artwork, a photo-style image or a diagram.',
        'Returns { ok, path, mime, bytes, model, artifacts }; the image is written under artifacts/.',
        'The result is NOT shown to you — call see_image if you need to look at it.',
      ].join('\n'),
      parameters: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'What to generate.' },
          model: {
            type: 'string',
            description: 'configured model to use; defaults to the first configured model that supports this',
          },
          path: {
            type: 'string',
            description: 'Optional relative path under artifacts/; default artifacts/generated/<kind>-<timestamp>.<ext>',
          },
          size: { type: 'string', description: 'Optional size hint, e.g. 1024x1024.' },
          seconds: { type: 'string', description: 'Optional duration hint.' },
        },
        required: ['prompt'],
      },
    },
  };

  protected extraBody(args: Record<string, unknown>): Record<string, unknown> {
    return { size: optionalString(args, 'size'), seconds: optionalString(args, 'seconds') };
  }
}

class GenerateSpeechTool extends GenerationTool {
  readonly name = 'generate_speech';
  protected readonly kind = 'speech' as const;

  readonly definition: ChatCompletionTool = {
    type: 'function',
    function: {
      name: 'generate_speech',
      description: [
        'Generate spoken audio from a text prompt with a configured text-to-speech model.',
        'Returns { ok, path, mime, bytes, model, artifacts }; the audio is written under artifacts/.',
        'The audio is NOT played or shown to you — do not try to transcribe it yourself.',
      ].join('\n'),
      parameters: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'The text to speak.' },
          model: {
            type: 'string',
            description: 'configured model to use; defaults to the first configured model that supports this',
          },
          path: {
            type: 'string',
            description: 'Optional relative path under artifacts/; default artifacts/generated/<kind>-<timestamp>.<ext>',
          },
          voice: { type: 'string', description: 'Optional voice name.' },
        },
        required: ['prompt'],
      },
    },
  };

  protected extraBody(args: Record<string, unknown>): Record<string, unknown> {
    return { voice: optionalString(args, 'voice') };
  }
}

class GenerateVideoTool extends GenerationTool {
  readonly name = 'generate_video';
  protected readonly kind = 'video' as const;

  readonly definition: ChatCompletionTool = {
    type: 'function',
    function: {
      name: 'generate_video',
      description: [
        'Generate a short video from a text prompt with a configured video model.',
        'Returns { ok, path, mime, bytes, model, artifacts }; the video is written under artifacts/.',
        'The video is NOT shown to you — it exists as a file the user can play.',
      ].join('\n'),
      parameters: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'What the video should show.' },
          model: {
            type: 'string',
            description: 'configured model to use; defaults to the first configured model that supports this',
          },
          path: {
            type: 'string',
            description: 'Optional relative path under artifacts/; default artifacts/generated/<kind>-<timestamp>.<ext>',
          },
          size: { type: 'string', description: 'Optional size hint.' },
          seconds: { type: 'string', description: 'Optional duration hint.' },
        },
        required: ['prompt'],
      },
    },
  };

  protected extraBody(args: Record<string, unknown>): Record<string, unknown> {
    return { size: optionalString(args, 'size'), seconds: optionalString(args, 'seconds') };
  }
}

// ---------------------------------------------------------------------------
// CoreToolsManager
// ---------------------------------------------------------------------------

// Every agent gets these six tools whatever the model can do. The generation
// tools are added on top, only when a configured model can serve that kind.
const CORE_TOOL_NAMES = [
  'read_file', 'execute_shell', 'write_file', 'apply_diff', 'stage_files', 'see_image',
];

export class CoreToolsManager {
  private readonly tools: Map<string, ITool>;
  private vfs?: VirtualFileSystem;

  // Kept as named fields so setVirtualFileSystem can call setVfs on each
  private readonly readFileTool = new ReadFileTool();
  private readonly shellTool = new ShellTool();
  private readonly writeFileTool = new WriteFileTool();
  private readonly applyDiffTool = new ApplyDiffTool();
  private readonly stageFilesTool = new StageFilesTool();
  private readonly seeImageTool = new SeeImageTool();
  private readonly generateImageTool = new GenerateImageTool();
  private readonly generateSpeechTool = new GenerateSpeechTool();
  private readonly generateVideoTool = new GenerateVideoTool();

  constructor(
    virtualFileSystem?: VirtualFileSystem,
    options: { container?: AppContainer } = {},
  ) {
    // Always register ALL tools so an execute() can never miss a tool that a
    // definition list offered; which DEFINITIONS are advertised is decided in
    // getToolDefinitions().
    const allTools: ITool[] = [
      this.readFileTool, this.shellTool, this.writeFileTool,
      this.applyDiffTool, this.stageFilesTool, this.seeImageTool,
      this.generateImageTool, this.generateSpeechTool, this.generateVideoTool,
    ];
    this.tools = new Map(allTools.map(tool => [tool.name, tool]));

    if (virtualFileSystem) this.setVirtualFileSystem(virtualFileSystem);
    if (options.container) this.setContainer(options.container);
  }

  /**
   * Inject VFS after construction.
   * Must be called before executing any VFS-dependent tool.
   */
  setVirtualFileSystem(vfs: VirtualFileSystem): void {
    this.vfs = vfs;
    for (const tool of this.tools.values()) {
      tool.setVfs?.(vfs);
    }
  }

  /** Inject the container the generation tools need before they execute. */
  setContainer(container: AppContainer): void {
    for (const tool of this.tools.values()) {
      tool.setContainer?.(container);
    }
  }

  isCoreTool(toolName: string): boolean { return this.tools.has(toolName); }

  getToolDefinitions(opts?: { generation?: GenerationFlags }): ChatCompletionTool[] {
    const names = new Set<string>(CORE_TOOL_NAMES);
    if (opts?.generation?.image) names.add('generate_image');
    if (opts?.generation?.speech) names.add('generate_speech');
    if (opts?.generation?.video) names.add('generate_video');
    return [...this.tools.values()]
      .filter(tool => names.has(tool.name))
      .map(tool => tool.definition);
  }

  async execute(
    toolName: string,
    toolCallId: string,
    args: Record<string, unknown>
  ): Promise<ChatCompletionToolMessageParam> {
    const tool = this.tools.get(toolName);
    if (!tool) return this.makeError(toolCallId, `Core tool not found: ${toolName}`);

    // ── Shell: special handling ────────────────────────────────────────────
    // Shell needs real paths for cwd, so we resolve args before execution.
    // stdout/stderr are sanitized afterwards to strip any leaked real paths.
    if (toolName === 'execute_shell') {
      if (!this.vfs) return this.makeShellError(toolCallId, 'VirtualFileSystem not initialized');

      // ShellTool itself resolves `working_directory` against the run root and
      // defaults to it, so arguments are forwarded untouched. Only the output
      // needs sanitising, because commands like `pwd` print real paths.
      const result = withConfinementNote(await tool.execute(args) as ShellExecutionResult);

      // Sanitize stdout and stderr — commands like `pwd` or `ls -la` will
      // print real filesystem paths that must not reach the model.
      const sanitized: ShellExecutionResult = {
        ...result,
        stdout: this.vfs.sanitizeErrorMessage(result.stdout),
        stderr: this.vfs.sanitizeErrorMessage(result.stderr),
      };

      return { role: 'tool', tool_call_id: toolCallId, content: JSON.stringify(sanitized) };
    }

    // ── All other tools: relative paths passed directly ───────────────────
    // Tools resolve paths internally via VFS, so:
    //   (a) no real-path resolution before execute()
    //   (b) no real paths in results → no leaks
    // We still sanitize the full output JSON as a safety net.

    const result = await tool.execute(args);

    // Sanitize the entire JSON output to catch any accidental real-path leaks
    const raw = JSON.stringify(result);
    const sanitized = this.vfs ? this.vfs.sanitizeErrorMessage(raw) : raw;

    return { role: 'tool', tool_call_id: toolCallId, content: sanitized };
  }

  private makeError(toolCallId: string, message: string): ChatCompletionToolMessageParam {
    return { role: 'tool', tool_call_id: toolCallId, content: message };
  }

  private makeShellError(toolCallId: string, stderr: string): ChatCompletionToolMessageParam {
    return {
      role: 'tool',
      tool_call_id: toolCallId,
      content: JSON.stringify({
        success: false, stdout: '', stderr,
        exitCode: null, timedOut: false, duration: 0,
        blocked: { rule: 'not-initialized' },
      }),
    };
  }
}

/**
 * Tool schemas for the current core tool set. Definitions cannot be cached:
 * which ones are advertised now depends on the generation flags, so they are
 * built per call.
 */
export function getCoreToolDefinitions(opts?: { generation?: GenerationFlags }): ChatCompletionTool[] {
  return new CoreToolsManager().getToolDefinitions(opts);
}