import { mkdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { ChatCompletionTool, ChatCompletionToolMessageParam } from 'openai/resources/chat/completions';
import type { SeeImageReceipt } from '@podlet/types';
import { VirtualFileSystem } from '../../system/sandbox';
import { prepareImage, normaliseMime, type PreparedImage } from '../../system/vision';
import { visionCache } from '../../system/vision-cache';
import { translateShell } from '../../system/shell_translate';
import { normalizeShellCwd, splitRooted } from '../../system/virtual_paths';

interface ITool {
  name: string;
  definition: ChatCompletionTool;
  execute(args: Record<string, unknown>): Promise<unknown>;
  setVfs?(vfs: VirtualFileSystem): void;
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
  /** Set when the user stopped the run; the process was killed like a timeout. */
  cancelled?: boolean;
  /** Normalised virtual cwd ('artifacts' or 'artifacts/trades'); never a physical path. */
  cwd?: string;
}

// ---------------------------------------------------------------------------
// Shell process-group management and bounded output capture
// ---------------------------------------------------------------------------

/** Grace period (ms) for pipes to drain after the process dies or is killed. */
const SHELL_STREAM_GRACE_MS = 1500;

/** Per-stream capture cap. Output beyond this is discarded, not buffered. */
const SHELL_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const SHELL_TRUNCATION_MARKER = '\n[output truncated at 2MB]';

/**
 * Live shell process-group ids (the pid of the detached session/group leader
 * spawned by ShellTool). `killAllShellChildren` signals them from gateway
 * shutdown (runtime.ts cleanup).
 */
export const liveShellProcessGroups = new Set<number>();

/** Send SIGTERM to every live shell process group (SIGTERM only, never hard). */
export function killAllShellChildren(): void {
  for (const pid of liveShellProcessGroups) {
    signalProcessGroup(pid);
  }
}

function signalProcessGroup(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 1) return;
  if (process.platform === 'win32') {
    try {
      // Kill the whole process tree; best-effort, errors are swallowed.
      const proc = Bun.spawn(['taskkill', '/pid', String(pid), '/T', '/F'], {
        stdout: 'ignore',
        stderr: 'ignore',
        stdin: 'ignore',
      });
      proc.exited.catch(() => {});
    } catch {
      // taskkill missing or spawn failed; nothing else to do.
    }
    return;
  }
  try {
    // Negative pid addresses the whole group; safe because `detached` made the
    // child its own session/group leader (pgid === pid).
    process.kill(-pid, 'SIGTERM');
  } catch {
    // ESRCH (group already gone) and pid-reuse races are swallowed.
  }
}

interface CapturedStream {
  /** Resolves once the stream ends, errors, or hits the byte cap. */
  done: Promise<string>;
  /** Decode what has been captured so far without waiting for EOF. */
  partial(): string;
  /** Stop reading and release the underlying reader. */
  cancel(): void;
}

/**
 * Read a byte stream into a string, stopping at the cap so a chatty or
 * never-closing pipe cannot buffer unbounded memory.
 */
function captureStream(stream: ReadableStream<Uint8Array> | undefined): CapturedStream {
  if (!stream) {
    return { done: Promise.resolve(''), partial: () => '', cancel: () => {} };
  }

  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  let stopped = false;

  const decode = (): string => {
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    const text = new TextDecoder().decode(merged);
    return truncated ? text + SHELL_TRUNCATION_MARKER : text;
  };

  const done = (async (): Promise<string> => {
    try {
      while (!stopped) {
        const { done: end, value } = await reader.read();
        if (end) break;
        if (!value || value.length === 0) continue;
        if (total + value.length > SHELL_MAX_OUTPUT_BYTES) {
          const remaining = SHELL_MAX_OUTPUT_BYTES - total;
          if (remaining > 0) {
            chunks.push(value.subarray(0, remaining).slice());
            total += remaining;
          }
          truncated = true;
          stopped = true;
          reader.cancel().catch(() => {});
          break;
        }
        chunks.push(value.slice());
        total += value.length;
      }
    } catch {
      // Stream errored or was cancelled; return whatever was captured.
    }
    return decode();
  })();

  return {
    done,
    partial: decode,
    cancel: () => {
      if (stopped) return;
      stopped = true;
      reader.cancel().catch(() => {});
    },
  };
}

function blockedResult(startTime: number, rule: string, message: string, cwd?: string): ShellExecutionResult {
  return {
    success: false,
    stdout: '',
    stderr: `${message}\n\n[This command was blocked by the shell guard before execution — it never ran, so it neither read nor wrote anything.]`,
    exitCode: null,
    timedOut: false,
    duration: Date.now() - startTime,
    blocked: { rule },
    ...(cwd !== undefined ? { cwd } : {}),
  };
}

/** Normalise the shell `cwd` argument to a virtual path, or explain the refusal. */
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
        '- Two working directories: workspace/ (read-only input) and artifacts/ (writable). `cwd` is REQUIRED: "workspace/" or "artifacts/", optionally a subdirectory (e.g. "artifacts/analysis").',
        '- Relative paths resolve against `cwd`; words starting with workspace/, artifacts/ or skills/ always mean that root (write ./skills/x for a local directory named like a root).',
        '- Never use absolute paths, ~ or .. (.. is blocked even inside a root). Only artifacts/ is writable.',
        '- The shell is bash-like Bun Shell: use $(...) for substitution; no & background, no |&, no $((...)), no loops or if, no ${x:-y}. Join commands with &&, ||, ;.',
        '- Paths inside script bodies (python -c "...", node -e "...") are relative to cwd and are not translated — use relative paths there.',
        '- stage_files copies workspace/a/b to artifacts/a/b (the workspace/ prefix is replaced).',
        '- The shell guard blocks out-of-root paths, absolute paths, home references, parent traversal and writes outside artifacts/ before execution with a "Blocked:" message; do not retry or work around them.',
        '',
        'NOT FOR: long-running servers, interactive commands (vim/ssh), watch modes, background processes.',
        'Timeout: default 30s, max 300s.',
      ].join('\n'),
      parameters: {
        type: 'object',
        properties: {
          command: {
            type: 'string',
            description: 'Shell command to execute (bash-like Bun Shell).',
          },
          cwd: {
            type: 'string',
            description: '"workspace/" or "artifacts/" (optionally a subdirectory, e.g. "artifacts/analysis"). Relative paths in the command resolve against it; words starting with workspace/, artifacts/ or skills/ are root paths.',
          },
          timeout: {
            type: 'number',
            description: 'Timeout in seconds. Default: 30, Min: 1, Max: 300.',
            minimum: 1,
            maximum: 300,
          },
        },
        required: ['command', 'cwd'],
      },
    },
  };

  private vfs?: VirtualFileSystem;
  setVfs(vfs: VirtualFileSystem) { this.vfs = vfs; }

  async execute(args: Record<string, any>, signal?: AbortSignal): Promise<ShellExecutionResult> {
    const { command, cwd: rawCwd, timeout = 30 } = args;
    const startTime = Date.now();
    let timedOut = false;
    let logicalCwd: string | undefined;

    try {
      const runRoot = this.vfs?.runRoot;
      if (!runRoot) throw new Error('VirtualFileSystem not initialized');

      const normalized = normalizeShellCwd(rawCwd);
      if (!normalized.ok) {
        return blockedResult(startTime, 'invalid-cwd', normalized.message);
      }
      const cwd = normalized.cwd;
      logicalCwd = cwd;

      const text = String(command ?? '');
      if (text.trim() === '') {
        return {
          success: false,
          stdout: '',
          stderr: 'No command provided.',
          exitCode: null,
          timedOut: false,
          duration: Date.now() - startTime,
          cwd,
        };
      }

      const translated = translateShell(text, { cwd }, this.vfs!);
      if (!translated.ok) {
        return blockedResult(startTime, translated.violation.rule, translated.violation.message, cwd);
      }

      let realCwd: string;
      try {
        realCwd = this.vfs!.resolveVirtual(cwd);
      } catch (err) {
        const message = this.vfs!.sanitizeErrorMessage(err);
        const rule = /symlink/i.test(message) ? 'symlink-escape' : 'invalid-cwd';
        return blockedResult(startTime, rule, message, cwd);
      }

      const rooted = splitRooted(cwd)!;
      if (rooted.root === 'artifacts') {
        await mkdir(realCwd, { recursive: true });
      } else {
        let info;
        try {
          info = await stat(realCwd);
        } catch {
          return blockedResult(startTime, 'invalid-cwd', `Blocked: cwd must be an existing directory — "${cwd}" does not exist.`, cwd);
        }
        if (!info.isDirectory()) {
          return blockedResult(startTime, 'invalid-cwd', `Blocked: cwd must be a directory — "${cwd}" is not a directory.`, cwd);
        }
      }

      // artifacts/ is the only writable directory, so it is also the only
      // scratch space: temp files and tool caches all land here.
      const artifactsDir = join(runRoot, 'artifacts');
      await mkdir(artifactsDir, { recursive: true });

      const runnerPath = join(import.meta.dir, '../../system/shell_runner.ts');
      const proc = Bun.spawn([process.execPath, runnerPath], {
        cwd: runRoot,
        // Own session/process group (setsid) on POSIX: lets us SIGTERM the
        // whole group so descendants cannot hold the pipes open forever.
        detached: process.platform !== 'win32',
        stdout: 'pipe',
        stderr: 'pipe',
        stdin: 'pipe',
        env: {
          // The gateway environment is passed through; temp files and tool
          // caches are redirected into artifacts/ because it is the only
          // writable directory.
          ...process.env,
          PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
          DEBIAN_FRONTEND: 'noninteractive',
          TMPDIR: artifactsDir,
          TMP: artifactsDir,
          TEMP: artifactsDir,
          BUN_TMPDIR: artifactsDir,
          XDG_CACHE_HOME: artifactsDir,
          BUN_INSTALL_CACHE_DIR: join(artifactsDir, 'bun'),
          npm_config_cache: join(artifactsDir, 'npm'),
          UV_CACHE_DIR: join(artifactsDir, 'uv'),
          UV_TOOL_DIR: join(artifactsDir, 'uv', 'tools'),
          PIP_CACHE_DIR: join(artifactsDir, 'pip'),
          CARGO_HOME: join(artifactsDir, 'cargo'),
          GOPATH: join(artifactsDir, 'go'),
          GOMODCACHE: join(artifactsDir, 'go', 'pkg', 'mod'),
          GOCACHE: join(artifactsDir, 'go', 'build'),
          XDG_DATA_HOME: join(artifactsDir, 'xdg-data'),
        },
      });

      liveShellProcessGroups.add(proc.pid);

      proc.stdin.write(JSON.stringify({ command: translated.command, cwd: realCwd }));
      await proc.stdin.end();

      const stdoutCapture = captureStream(proc.stdout);
      const stderrCapture = captureStream(proc.stderr);

      let cancelledByUser = false;
      let terminated = false;
      let graceTimer: ReturnType<typeof setTimeout> | null = null;
      let graceStarted = false;
      let resolveGrace!: () => void;
      const graceDeadline = new Promise<void>((resolve) => { resolveGrace = resolve; });

      // The grace clock starts when the process dies (for any reason) or is
      // killed, whichever comes first. Once it elapses, pipe reads stop waiting
      // so a background child holding the pipe write-ends cannot hang the call.
      const startGrace = () => {
        if (graceStarted) return;
        graceStarted = true;
        graceTimer = setTimeout(resolveGrace, SHELL_STREAM_GRACE_MS);
      };

      // Timeout and cancellation share this single termination path.
      const terminate = () => {
        if (terminated) return;
        terminated = true;
        signalProcessGroup(proc.pid);
        startGrace();
      };

      const killTimer = setTimeout(() => { timedOut = true; terminate(); }, timeout * 1000);

      const onAbort = () => { cancelledByUser = true; terminate(); };
      if (signal) {
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      }

      proc.exited.then(() => startGrace(), () => startGrace());

      const boundedText = async (capture: CapturedStream): Promise<string> => {
        const raced = await Promise.race([
          capture.done.then(text => ({ text })),
          graceDeadline.then(() => null),
        ]);
        if (raced !== null) return raced.text;
        capture.cancel();
        return capture.partial();
      };

      const [stdout, rawStderr, exitCode] = await Promise.all([
        boundedText(stdoutCapture),
        boundedText(stderrCapture),
        Promise.race([
          proc.exited as Promise<number | null>,
          graceDeadline.then(() => proc.exitCode ?? null),
        ]),
      ]);

      const stderr = rawStderr;

      clearTimeout(killTimer);
      if (graceTimer !== null) clearTimeout(graceTimer);
      // The process is gone: no abort listener or registry entry may outlive it.
      signal?.removeEventListener('abort', onAbort);
      liveShellProcessGroups.delete(proc.pid);
      const duration = Date.now() - startTime;

      if (cancelledByUser) {
        return {
          success: false,
          stdout,
          stderr: stderr + '\n\n[Command cancelled by the user]',
          exitCode: null,
          timedOut: false,
          duration,
          cancelled: true,
          cwd,
        };
      }

      if (timedOut) {
        return {
          success: false,
          stdout,
          stderr: stderr + `\n\n[Command timed out after ${timeout}s and was terminated]`,
          exitCode: null,
          timedOut: true,
          duration,
          cwd,
        };
      }

      return {
        success: exitCode === 0,
        stdout,
        stderr,
        exitCode,
        timedOut: false,
        duration,
        cwd,
      };
    } catch (error) {
      return {
        success: false, stdout: '',
        stderr: error instanceof Error ? error.message : String(error),
        exitCode: null, timedOut, duration: Date.now() - startTime,
        ...(logicalCwd !== undefined ? { cwd: logicalCwd } : {}),
      };
    }
  }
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
        'The workspace/ prefix is replaced: workspace/data/a.csv is copied to artifacts/data/a.csv; the response lists artifacts/... paths. To rename or copy inside artifacts use cp via execute_shell.',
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
// AskParentTool
// ---------------------------------------------------------------------------

/** Name of the subagent-only question tool. */
export const ASK_PARENT_TOOL_NAME = 'ask_parent';

/**
 * `ask_parent` is never executed as a plain tool: the chat loop intercepts the
 * call, suspends the child with `ParentQuestionPending` and lets the delegation
 * manager resume it with the answer. The tool is registered so
 * `isCoreTool('ask_parent')` is true (the loop's dispatch can recognise it) and
 * so a model that calls it anyway gets a readable result instead of
 * "tool not found".
 *
 * It is NOT in the always-advertised core set: it is appended to the request
 * tool list only when the caller is a subagent (see agent_client.ts).
 */
class AskParentTool implements ITool {
  readonly name = ASK_PARENT_TOOL_NAME;

  readonly definition: ChatCompletionTool = {
    type: 'function',
    function: {
      name: ASK_PARENT_TOOL_NAME,
      description: [
        'Ask the agent that delegated this task a question when you cannot continue without an answer.',
        'Use it only when you are blocked on a decision or a missing fact that only that agent can supply.',
        '',
        'RULES:',
        '- Call ask_parent ALONE in a message: no other tool call may accompany it.',
        '- Ask one specific question. Do NOT restate the task — the conversation is kept, you will get the answer back in it.',
        '- Your turn ends when you call it. When the answer arrives you continue from where you stopped.',
      ].join('\n'),
      parameters: {
        type: 'object',
        properties: {
          question: {
            type: 'string',
            description:
              'The single question you need answered to continue (e.g. "Which branch should I target?").',
          },
        },
        required: ['question'],
      },
    },
  };

  async execute(): Promise<{ error: string }> {
    return {
      error: `${ASK_PARENT_TOOL_NAME} is handled by the agent loop and cannot be executed as a plain tool`,
    };
  }
}

// ---------------------------------------------------------------------------
// CoreToolsManager
// ---------------------------------------------------------------------------

// The always-advertised core set. Every agent gets these tools whatever the
// model can do. ask_parent is deliberately absent: it is only offered to a
// subagent (a frame with a parent_frame_id).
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
  private readonly askParentTool = new AskParentTool();

  constructor(virtualFileSystem?: VirtualFileSystem) {
    // Always register ALL tools so an execute() can never miss a tool that a
    // definition list offered; which DEFINITIONS are advertised is decided in
    // getToolDefinitions().
    const allTools: ITool[] = [
      this.readFileTool, this.shellTool, this.writeFileTool,
      this.applyDiffTool, this.stageFilesTool, this.seeImageTool,
      this.askParentTool,
    ];
    this.tools = new Map(allTools.map(tool => [tool.name, tool]));

    if (virtualFileSystem) this.setVirtualFileSystem(virtualFileSystem);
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

  isCoreTool(toolName: string): boolean { return this.tools.has(toolName); }

  getToolDefinitions(): ChatCompletionTool[] {
    const names = new Set<string>(CORE_TOOL_NAMES);
    return [...this.tools.values()]
      .filter(tool => names.has(tool.name))
      .map(tool => tool.definition);
  }
  async execute(
    toolName: string,
    toolCallId: string,
    args: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<ChatCompletionToolMessageParam> {
    const tool = this.tools.get(toolName);
    if (!tool) return this.makeError(toolCallId, `Core tool not found: ${toolName}`);

    // ── Shell: special handling ────────────────────────────────────────────
    // Shell needs real paths for cwd, so we resolve args before execution.
    // stdout/stderr are sanitized afterwards to strip any leaked real paths.
    if (toolName === 'execute_shell') {
      if (!this.vfs) return this.makeShellError(toolCallId, 'VirtualFileSystem not initialized');

      // ShellTool validates the virtual `cwd` argument, translates the command
      // and spawns the runner in the real cwd. Only the output needs
      // sanitising, because commands like `pwd` print real paths.
      // The shell tool is the only core tool that can be interrupted: it holds a
      // live process, everything else is a short in-process call.
      const result = await this.shellTool.execute(args, signal) as ShellExecutionResult;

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
 * a fresh CoreToolsManager is cheap and keeps the advertised set in one place.
 */
export function getCoreToolDefinitions(): ChatCompletionTool[] {
  return new CoreToolsManager().getToolDefinitions();
}

/**
 * The `ask_parent` schema. Handed out separately from `getCoreToolDefinitions()`
 * because only a subagent may be offered it: a top-level agent has nobody to
 * ask, and advertising it there would change its tool list for no benefit.
 */
export function getAskParentToolDefinition(): ChatCompletionTool {
  return new AskParentTool().definition;
}
