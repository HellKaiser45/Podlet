#!/usr/bin/env bun
/**
 * verify-jail — prove that the Landlock jail really confines reads AND writes.
 *
 * Must run on Linux with Landlock enabled (the container image qualifies).
 * Landlock is irreversible per process, which is why the checks live in their
 * own short-lived script: this process jails itself, runs the probes, prints a
 * PASS/FAIL table and exits non-zero on any deviation.
 *
 *   # inside the repo (or the container, at /app):
 *   bun run scripts/verify-jail.ts <writable-dir>
 *
 *   # via compose:
 *   docker compose run --rm gateway bun run scripts/verify-jail.ts /app/workspace
 *
 * `<writable-dir>` defaults to process.cwd(). It plays the role of the run root
 * (workspace/ or artifacts/) that the gateway hands to shell tools.
 *
 * The module under test is the PRODUCTION one, imported directly, so the
 * ruleset exercised here is the same one shell tools get.
 */

import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { applyLandlock, DEFAULT_READ_DIRS, DEFAULT_READ_FILES, probeLandlock } from '../apps/gateway/src/system/landlock';

interface Row {
  probe: string;
  expected: string;
  observed: string;
  ok: boolean;
}

const rows: Row[] = [];

/** Errnos that mean "the kernel refused the access" (i.e. the jail worked). */
const DENIED_CODES = new Set(['EACCES', 'EPERM']);

function errnoCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (typeof code === 'string') return code;
  return error instanceof Error ? error.message : String(error);
}

function expectDenied(probe: string, action: () => void): void {
  try {
    action();
    rows.push({ probe, expected: 'denied (EACCES)', observed: 'ALLOWED', ok: false });
  } catch (error) {
    const observed = errnoCode(error);
    // ENOENT here is a FAIL, not a pass: a missing path proves nothing about
    // confinement, it only means the probe target is absent on this image.
    rows.push({ probe, expected: 'denied (EACCES)', observed, ok: DENIED_CODES.has(observed) });
  }
}

function expectAllowed(probe: string, action: () => void): void {
  try {
    action();
    rows.push({ probe, expected: 'allowed', observed: 'ok', ok: true });
  } catch (error) {
    rows.push({ probe, expected: 'allowed', observed: errnoCode(error), ok: false });
  }
}

function printTable(): number {
  const width = Math.max(...rows.map(row => row.probe.length), 'probe'.length);
  const expectedWidth = Math.max(...rows.map(row => row.expected.length), 'expected'.length);
  const observedWidth = Math.max(...rows.map(row => row.observed.length), 'observed'.length);

  const line = (a: string, b: string, c: string, d: string) =>
    `  ${a.padEnd(width)}  ${b.padEnd(expectedWidth)}  ${c.padEnd(observedWidth)}  ${d}`;

  console.log(line('probe', 'expected', 'observed', 'result'));
  console.log(`  ${'-'.repeat(width)}  ${'-'.repeat(expectedWidth)}  ${'-'.repeat(observedWidth)}  ------`);
  for (const row of rows) {
    console.log(line(row.probe, row.expected, row.observed, row.ok ? 'PASS' : 'FAIL'));
  }

  return rows.filter(row => !row.ok).length;
}

// --- setup (runs BEFORE the jail: these writes must always succeed) ----------

const jailRoot = resolve(process.argv[2] ?? process.cwd());
mkdirSync(jailRoot, { recursive: true });
const insideFile = join(jailRoot, '.verify-jail-inside.txt');
const insideCreated = join(jailRoot, '.verify-jail-created.txt');
const outsideFile = `/tmp/podlet-verify-jail-${process.pid}.txt`;

writeFileSync(insideFile, 'podlet jail probe\n');
rmSync(insideCreated, { force: true });
rmSync(outsideFile, { force: true });

// --- apply the same jail the gateway applies --------------------------------

const probe = probeLandlock();
if (!probe.applied) {
  console.error(`verify-jail: landlock unavailable (${probe.reason}): ${probe.message}`);
  console.error('verify-jail: cannot verify confinement here — exiting non-zero.');
  process.exit(1);
}

const status = applyLandlock({
  writableDirs: [jailRoot],
  writableFiles: ['/dev/null', '/dev/tty'],
});

if (!status.applied) {
  console.error(`verify-jail: could not apply the jail: ${status.message}`);
  console.error('verify-jail: exiting non-zero without running any probe.');
  process.exit(1);
}

console.log(`verify-jail: landlock ABI ${status.abi}, run root ${jailRoot}`);
console.log(`verify-jail: read allowlist ${[...DEFAULT_READ_DIRS, ...DEFAULT_READ_FILES].join(' ')}\n`);

// --- reads outside the allowlist must fail ----------------------------------

expectDenied('read /root/.ssh/id_rsa', () => {
  readFileSync('/root/.ssh/id_rsa');
});
expectDenied('read /root/.bashrc', () => {
  readFileSync('/root/.bashrc');
});
expectDenied('readdir /root', () => {
  readdirSync('/root');
});
expectDenied('read /proc/self/environ', () => {
  readFileSync('/proc/self/environ');
});

// --- reads inside the allowlist must succeed --------------------------------

expectAllowed('read /etc/passwd (documented trade-off)', () => {
  readFileSync('/etc/passwd');
});
expectAllowed('readdir /usr/lib', () => {
  readdirSync('/usr/lib');
});
expectAllowed('read /dev/urandom', () => {
  // open + a single read: readFileSync would block forever on a device that
  // never reaches EOF.
  const fd = openSync('/dev/urandom', 'r');
  try {
    readSync(fd, Buffer.alloc(8), 0, 8, null);
  } finally {
    closeSync(fd);
  }
});
expectAllowed('read run-root file', () => {
  readFileSync(insideFile);
});

// --- writes outside the allowlist must fail (regression check) --------------

expectDenied('write /tmp probe file', () => {
  writeFileSync(outsideFile, 'should not be writable\n');
});
expectDenied('write /root probe file', () => {
  writeFileSync('/root/podlet-verify-jail.txt', 'should not be writable\n');
});

// --- writes inside the allowlist must succeed -------------------------------

expectAllowed('write run-root file', () => {
  writeFileSync(insideCreated, 'written inside the jail\n');
});
expectAllowed('read back run-root file', () => {
  readFileSync(insideCreated);
});

// --- report -----------------------------------------------------------------

const failures = printTable();

// Best-effort cleanup; anything left behind would itself be a violation.
rmSync(outsideFile, { force: true });

if (failures > 0) {
  console.error(`\nverify-jail: ${failures} of ${rows.length} probes FAILED`);
  process.exit(1);
}

console.log(`\nverify-jail: all ${rows.length} probes passed`);
