import { dlopen, FFIType, ptr, toArrayBuffer, CString } from 'bun:ffi';

// ---------------------------------------------------------------------------
// Landlock read + write confinement
// ---------------------------------------------------------------------------
//
// Landlock is a Linux LSM that lets an unprivileged process drop its own
// filesystem rights irreversibly. glibc ships NO wrappers for it, so every call
// here goes through raw `syscall()`. The syscall numbers below are identical on
// x86_64 and aarch64 (the architecturally assigned numbers), which is why one
// constant set covers both.
//
// IMPORTANT: applying a ruleset is permanent for the calling process and is
// inherited by everything it execs. This module must therefore only ever be
// called by a throwaway process (see jail_launcher.ts) or by a process that
// genuinely intends to spend the rest of its life confined.

const SYS_LANDLOCK_CREATE_RULESET = 444;
const SYS_LANDLOCK_ADD_RULE = 445;
const SYS_LANDLOCK_RESTRICT_SELF = 446;

const LANDLOCK_CREATE_RULESET_VERSION = 1;
const LANDLOCK_RULE_PATH_BENEATH = 1;

const PR_SET_NO_NEW_PRIVS = 38;

// Filesystem access rights, in the Landlock UAPI bit order
// (include/uapi/linux/landlock.h):
//   1<<0 EXECUTE   1<<1 WRITE_FILE   1<<2 READ_FILE   1<<3 READ_DIR
//   1<<4 REMOVE_DIR ... 1<<13 REFER, 1<<14 TRUNCATE.
//
// EXECUTE (1<<0) is deliberately NOT handled: confining it would require
// allowlisting every interpreter and binary in the image, and it buys nothing —
// a confined process can only exec a file it can already read.
const ACCESS_FS_WRITE_FILE = 1n << 1n;
const ACCESS_FS_READ_FILE = 1n << 2n;
const ACCESS_FS_READ_DIR = 1n << 3n;
const ACCESS_FS_REMOVE_DIR = 1n << 4n;
const ACCESS_FS_REMOVE_FILE = 1n << 5n;
const ACCESS_FS_MAKE_CHAR = 1n << 6n;
const ACCESS_FS_MAKE_DIR = 1n << 7n;
const ACCESS_FS_MAKE_REG = 1n << 8n;
const ACCESS_FS_MAKE_SOCK = 1n << 9n;
const ACCESS_FS_MAKE_FIFO = 1n << 10n;
const ACCESS_FS_MAKE_BLOCK = 1n << 11n;
const ACCESS_FS_MAKE_SYM = 1n << 12n;
const ACCESS_FS_REFER = 1n << 13n; // ABI >= 2 only
const ACCESS_FS_TRUNCATE = 1n << 14n; // ABI >= 3 only

const O_CLOEXEC = 0x80000;
const O_DIRECTORY = 0x10000;
// O_PATH has no `fs.constants` entry in Node; the value is 0x200000 on every
// Linux architecture we target. O_PATH cannot read or write the target, so
// holding one is safe under the very ruleset being built from it.
const O_PATH = 0x200000;

const ENOSYS = 38;
const EOPNOTSUPP = 95;

// ABI >= 2 and >= 3 are the points where new rights became legal to name in a
// ruleset. Naming them on an older kernel makes landlock_add_rule fail EINVAL.
const ABI_REFER = 2;
const ABI_TRUNCATE = 3;

type Libc = ReturnType<typeof openLibc>;

function openLibc() {
  return dlopen('libc.so.6', {
    // `long syscall(long number, ...)` — bun:ffi cannot express a varargs
    // signature, so the pointer arguments are passed as BigInts produced by
    // ptr() and every slot is declared i64. The kernel only ever looks at the
    // slots it needs, so extra zeroes are harmless.
    syscall: {
      args: [FFIType.i64, FFIType.i64, FFIType.i64, FFIType.i64, FFIType.i64, FFIType.i64],
      returns: FFIType.i64,
    },
    open: {
      args: [FFIType.ptr, FFIType.i32, FFIType.i32],
      returns: FFIType.i32,
    },
    close: { args: [FFIType.i32], returns: FFIType.i32 },
    prctl: {
      args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64],
      returns: FFIType.i32,
    },
    __errno_location: { args: [], returns: FFIType.ptr },
    strerror: { args: [FFIType.i32], returns: FFIType.ptr },
  });
}

let cachedLibc: Libc | null = null;

function libc(): Libc {
  cachedLibc ??= openLibc();
  return cachedLibc;
}

function errno(): number {
  const location = libc().symbols.__errno_location();
  if (!location) return 0;
  return new DataView(toArrayBuffer(location, 0, 4)).getInt32(0, true);
}

function errnoMessage(code: number): string {
  try {
    const message = libc().symbols.strerror(code);
    return message ? new CString(message).toString() : `errno ${code}`;
  } catch {
    return `errno ${code}`;
  }
}

function toPtr(buffer: Uint8Array): bigint {
  return BigInt(ptr(buffer));
}

function currentAbi(): number | null {
  const result = libc().symbols.syscall(
    BigInt(SYS_LANDLOCK_CREATE_RULESET), 0n, 0n,
    BigInt(LANDLOCK_CREATE_RULESET_VERSION), 0n, 0n,
  );
  return result > 0n ? Number(result) : null;
}

function openPath(path: string, directory: boolean): number {
  const flags = O_PATH | O_CLOEXEC | (directory ? O_DIRECTORY : 0);
  const fd = libc().symbols.open(ptr(Buffer.from(`${path}\0`, 'utf8')), flags, 0);
  if (fd < 0) {
    throw new LandlockError(errno(), `cannot open "${path}": ${errnoMessage(errno())}`);
  }
  return fd;
}

class LandlockError extends Error {
  readonly errno: number;
  constructor(code: number, message: string) {
    super(message);
    this.name = 'LandlockError';
    this.errno = code;
  }
}

export interface LandlockApplied {
  applied: true;
  abi: number;
}

export interface LandlockUnavailable {
  applied: false;
  /** `unsupported` = kernel/ABI missing, `not-linux` = other OS, `error` = syscall failed. */
  reason: 'unsupported' | 'not-linux' | 'error';
  message: string;
  errno?: number;
}

export type LandlockStatus = LandlockApplied | LandlockUnavailable;

/**
 * Read-only roots granted on top of the write roots (which are always readable
 * too). These are the Debian/OCI runtime paths a shell, a TLS stack and a
 * dynamic loader need, plus the common system tool locations (`/usr/local`,
 * `/opt`, `/snap`) where host CLI tools are installed. The shell tool adds
 * every directory on PATH and the two git/ssh files (~/.gitconfig,
 * ~/.ssh/known_hosts) on top of this list.
 *
 * `/etc` is on the list for one reason: TLS. `ca-certificates.crt`, the
 * resolver config and the dynamic loader's config all live there, and denying
 * it kills every HTTPS call the agent makes. The known trade-off is that
 * `/etc/passwd`, `/etc/hosts` and `/etc/shadow`-style files become readable
 * too. `/etc/passwd` and `/etc/hosts` are world-readable by design and hold no
 * secrets; anything genuinely sensitive that would live under /etc (shadow
 * hashes) is root-only, and the jail only ever runs as a non-root user. The
 * confinement target is the stuff that actually holds secrets and is denied
 * here: ~/.ssh, ~/.aws, the home directory, /root, and /proc/*\/environ.
 *
 * `/proc` and the rest of `/dev` are NOT allowlisted for that reason.
 */
// `/tmp` stays readable, so a jailed shell can read other processes' temp files in the container.
// `/usr/local`, `/opt` and `/snap` are optional tool locations: applyLandlock
// skips read roots that do not exist on the host.
export const DEFAULT_READ_DIRS: readonly string[] = [
  '/usr', '/usr/local', '/lib', '/lib64', '/bin', '/sbin', '/opt', '/snap', '/etc', '/tmp',
];

/**
 * Char devices that must stay readable. `READ_DIR` is meaningless on them (they
 * are not directories) so they are granted READ_FILE on the device inode
 * itself; the parent /dev stays unreadable.
 */
export const DEFAULT_READ_FILES: readonly string[] = ['/dev/null', '/dev/urandom'];

export interface LandlockOptions {
  /** Directories the confined process may modify (recursively). Always readable. */
  writableDirs: string[];
  /** Individual files the confined process may write to (character devices). */
  writableFiles?: string[];
  /** Extra read-only directories, on top of DEFAULT_READ_DIRS. */
  readableDirs?: string[];
  /** Extra read-only files, on top of DEFAULT_READ_FILES. */
  readableFiles?: string[];
}

/**
 * Probe whether this kernel supports Landlock. Non-destructive: it only asks
 * for the ABI version, it does not create or apply a ruleset.
 */
export function probeLandlock(): LandlockStatus {
  if (process.platform !== 'linux') {
    return { applied: false, reason: 'not-linux', message: `Landlock is Linux-only (platform is ${process.platform})` };
  }
  try {
    const abi = currentAbi();
    if (abi === null) {
      const code = errno();
      // ENOSYS: the syscall does not exist (older kernel, or built without it).
      // EOPNOTSUPP: the syscall exists but the LSM is disabled (lsm= boot arg).
      if (code === ENOSYS || code === EOPNOTSUPP) {
        return { applied: false, reason: 'unsupported', message: 'kernel does not support landlock', errno: code };
      }
      return { applied: false, reason: 'error', message: errnoMessage(code), errno: code };
    }
    return { applied: true, abi };
  } catch (err) {
    return {
      applied: false,
      reason: 'error',
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Apply an irreversible read + write Landlock ruleset to the CURRENT process.
 *
 * Everything not covered by `writableDirs` / `writableFiles` becomes
 * unwritable: no file creation, no truncation, no unlink, no rename, no mkdir —
 * anywhere on the filesystem. Everything not covered by `writableDirs` /
 * `readableDirs` / `readableFiles` becomes UNREADABLE: no open, no readdir.
 * Executes are untouched.
 *
 * Reads must be confined in-kernel because shell_guard only inspects the
 * command string, and `python -c`, `awk`, `find -exec`, `xargs` and friends
 * trivially step around it: without read rules the jail leaked ~/.ssh.
 *
 * After this returns `applied: true` the confinement cannot be lifted, revoked
 * or widened by this process or any child it execs.
 */
export function applyLandlock(options: LandlockOptions): LandlockStatus {
  const probe = probeLandlock();
  if (!probe.applied) return probe;

  const { abi } = probe;
  const lib = libc();

  let writeAccess = ACCESS_FS_WRITE_FILE
    | ACCESS_FS_REMOVE_DIR | ACCESS_FS_REMOVE_FILE
    | ACCESS_FS_MAKE_CHAR | ACCESS_FS_MAKE_DIR | ACCESS_FS_MAKE_REG
    | ACCESS_FS_MAKE_SOCK | ACCESS_FS_MAKE_FIFO | ACCESS_FS_MAKE_BLOCK
    | ACCESS_FS_MAKE_SYM;
  if (abi >= ABI_REFER) writeAccess |= ACCESS_FS_REFER;
  if (abi >= ABI_TRUNCATE) writeAccess |= ACCESS_FS_TRUNCATE;

  // READ_FILE and READ_DIR are ABI-1 rights, but both are needed together:
  // READ_FILE alone breaks the tree walk (readdir on a parent still fails) and
  // READ_DIR alone lets a process stat a directory but never open a file in it.
  const readAccess = ACCESS_FS_READ_FILE | ACCESS_FS_READ_DIR;

  const writableDirs = options.writableDirs;
  const writableFiles = options.writableFiles ?? [];

  // The write roots are read roots too: a jail whose process cannot read back
  // its own workspace is useless. Debian runtime paths are added for the shell
  // and the TLS stack.
  const writeRoots = new Set(writableDirs);
  const readOnlyDirs = (options.readableDirs ?? DEFAULT_READ_DIRS)
    .filter(dir => !writeRoots.has(dir));
  const alreadyReadable = new Set(writableFiles);
  const readOnlyFiles = (options.readableFiles ?? DEFAULT_READ_FILES)
    .filter(file => !alreadyReadable.has(file));

  /**
   * Build one ruleset and latch it into the process. Throws LandlockError.
   * Nothing is applied until the final landlock_restrict_self, so a failure
   * here leaves the process unconfined and safe to retry with fewer rights.
   */
  const restrict = (confineReads: boolean): void => {
    const handled = confineReads ? writeAccess | readAccess : writeAccess;
    const openedFds: number[] = [];
    let rulesetFd = -1;

    try {
      // `struct landlock_ruleset_attr { __u64 handled_access_fs; }`
      const attr = new Uint8Array(8);
      new DataView(attr.buffer).setBigUint64(0, handled, true);
      rulesetFd = Number(lib.symbols.syscall(
        BigInt(SYS_LANDLOCK_CREATE_RULESET), toPtr(attr), 8n, 0n, 0n, 0n,
      ));
      if (rulesetFd < 0) {
        throw new LandlockError(errno(), `landlock_create_ruleset: ${errnoMessage(errno())}`);
      }

      const addRule = (allowedAccess: bigint, parentFd: number) => {
        // `struct path_beneath_attr { __u64 allowed_access; __s32 parent_fd; }` —
        // the kernel requires this struct to be PACKED (12 bytes, no padding).
        const rule = new Uint8Array(12);
        const view = new DataView(rule.buffer);
        view.setBigUint64(0, allowedAccess, true);
        view.setInt32(8, parentFd, true);
        // NOTE: landlock_add_rule takes FOUR arguments. Omitting `flags` shifts
        // the argument registers and the kernel answers EINVAL.
        const result = lib.symbols.syscall(
          BigInt(SYS_LANDLOCK_ADD_RULE), BigInt(rulesetFd),
          BigInt(LANDLOCK_RULE_PATH_BENEATH), toPtr(rule), 0n, 0n,
        );
        if (result < 0n) {
          throw new LandlockError(errno(), `landlock_add_rule: ${errnoMessage(errno())}`);
        }
      };

      // Write roots. Strict: a missing write root means the caller asked for
      // something impossible, and the jail must not pretend otherwise.
      for (const dir of writableDirs) {
        const fd = openPath(dir, true);
        openedFds.push(fd);
        addRule(handled, fd);
      }

      // Read-only roots. Tolerant: an image without /lib64 is no reason to lose
      // the whole jail; the path simply stays unreadable, which is the
      // conservative outcome.
      if (confineReads) {
        for (const dir of readOnlyDirs) {
          let fd: number;
          try {
            fd = openPath(dir, true);
          } catch {
            continue;
          }
          openedFds.push(fd);
          try {
            addRule(readAccess, fd);
          } catch {
            // not a directory (e.g. a symlink to a file) — leave it unreadable
          }
        }
      }

      // Character devices need their own rules: a ruleset that handles
      // READ_FILE/WRITE_FILE denies `> /dev/null`, which breaks almost every
      // tool (git's "could not open '/dev/null'"). Only the file rights are
      // granted on them so they cannot be truncated or replaced, and /dev
      // itself stays unreadable. A missing device (e.g. no tty in a container)
      // is skipped rather than failing the whole jail.
      for (const file of writableFiles) {
        let fd: number;
        try {
          fd = openPath(file, false);
        } catch {
          continue;
        }
        openedFds.push(fd);
        // A path under /dev can resolve to something that is not a filesystem
        // object at all (/dev/stdout is a pipe behind /proc/self/fd/1).
        // landlock_add_rule rejects those with EBADFD, and one such device must
        // not cost us the whole ruleset — that would silently disable the jail.
        // Skipping the rule means the path is simply not reachable, which is
        // the conservative outcome.
        try {
          addRule(confineReads ? ACCESS_FS_WRITE_FILE | ACCESS_FS_READ_FILE : ACCESS_FS_WRITE_FILE, fd);
        } catch {
          // not a filesystem object; leave it outside the writable set
        }
      }

      // Read-only devices (/dev/null, /dev/urandom). READ_FILE only: they are
      // not directories, so READ_DIR would be rejected by the kernel.
      if (confineReads) {
        for (const file of readOnlyFiles) {
          let fd: number;
          try {
            fd = openPath(file, false);
          } catch {
            continue;
          }
          openedFds.push(fd);
          try {
            addRule(ACCESS_FS_READ_FILE, fd);
          } catch {
            // not a filesystem object; leave it unreadable
          }
        }
      }

      // PR_SET_NO_NEW_PRIVS must be set BEFORE landlock_restrict_self: without
      // it the kernel refuses with EPERM, because a setuid binary could
      // otherwise regain the rights we just dropped.
      if (lib.symbols.prctl(PR_SET_NO_NEW_PRIVS, 1n, 0n, 0n, 0n) !== 0) {
        throw new LandlockError(errno(), `prctl(PR_SET_NO_NEW_PRIVS): ${errnoMessage(errno())}`);
      }

      const restrictResult = lib.symbols.syscall(
        BigInt(SYS_LANDLOCK_RESTRICT_SELF), BigInt(rulesetFd), 0n, 0n, 0n, 0n,
      );
      if (restrictResult < 0n) {
        throw new LandlockError(errno(), `landlock_restrict_self: ${errnoMessage(errno())}`);
      }
    } finally {
      // The ruleset is already latched into the process at restrict_self time;
      // the fds exist only to build it. Closing them keeps them out of the exec.
      for (const fd of openedFds) lib.symbols.close(fd);
      if (rulesetFd >= 0) lib.symbols.close(rulesetFd);
    }
  };

  try {
    restrict(true);
    return { applied: true, abi };
  } catch (readError) {
    // Degrade loudly, never silently: a write-only jail still confines writes
    // (the old behaviour) but leaves reads to shell_guard, which is bypassable.
    // The process is still unconfined at this point, so retrying is safe.
    const detail = readError instanceof Error ? readError.message : String(readError);
    console.error(
      '[landlock] WARNING: read confinement could NOT be applied ' +
        `(${detail}). Falling back to a WRITE-ONLY ruleset (kernel ABI ${abi}): ` +
        'inside this jail READS ARE UNCONFINED — ~/.ssh, /root and /proc/*/environ ' +
        'are reachable by any tool that dodges shell_guard.',
    );
    try {
      restrict(false);
      return { applied: true, abi };
    } catch (fallbackError) {
      const code = fallbackError instanceof LandlockError ? fallbackError.errno : undefined;
      return {
        applied: false,
        reason: 'error',
        message: fallbackError instanceof Error ? fallbackError.message : String(fallbackError),
        errno: code,
      };
    }
  }
}