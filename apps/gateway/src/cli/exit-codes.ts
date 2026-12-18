import type { CliResultRecord } from '@podlet/types';

/** Single source of truth for CLI exit codes. */
export const EXIT_OK = 0;
export const EXIT_GENERAL_ERROR = 1;
export const EXIT_USAGE = 2;
export const EXIT_DENIED_BY_POLICY = 3;
export const EXIT_TIMEOUT = 4;
export const EXIT_INTERRUPTED = 5;
export const EXIT_SIGINT = 130;

export const EXIT_CODES = {
  ok: EXIT_OK,
  generalError: EXIT_GENERAL_ERROR,
  usage: EXIT_USAGE,
  deniedByPolicy: EXIT_DENIED_BY_POLICY,
  timeout: EXIT_TIMEOUT,
  interrupted: EXIT_INTERRUPTED,
  sigint: EXIT_SIGINT,
} as const;

const SIGINT_STOP_REASONS = new Set(['sigint', 'signal_sigint']);
const TIMEOUT_STOP_REASONS = new Set(['timeout', 'timed_out']);
const INTERRUPTED_STOP_REASONS = new Set(['cancelled', 'canceled', 'interrupted', 'stopped']);
const DENIED_STOP_REASONS = new Set(['denied', 'denied-by-policy', 'denied_by_policy', 'policy']);

/** Map a stop reason string to an exit code, or null when it has no mapping. */
export function exitCodeForStopReason(stopReason?: string | null): number | null {
  if (!stopReason) return null;
  const normalized = stopReason.toLowerCase();
  if (SIGINT_STOP_REASONS.has(normalized)) return EXIT_SIGINT;
  if (TIMEOUT_STOP_REASONS.has(normalized)) return EXIT_TIMEOUT;
  if (INTERRUPTED_STOP_REASONS.has(normalized)) return EXIT_INTERRUPTED;
  if (DENIED_STOP_REASONS.has(normalized)) return EXIT_DENIED_BY_POLICY;
  return null;
}

/**
 * Map a terminal result record to a process exit code. A `success` subtype
 * still carrying `isError: true` is a failure (exit 1), mirroring Claude Code.
 */
export function exitCodeForResult(result?: CliResultRecord | null): number {
  if (!result) return EXIT_GENERAL_ERROR;

  const fromStopReason = exitCodeForStopReason(result.stopReason);
  if (fromStopReason !== null) return fromStopReason;

  switch (result.subtype) {
    case 'error_denied':
      return EXIT_DENIED_BY_POLICY;
    case 'error_timeout':
      return EXIT_TIMEOUT;
    case 'error_cancelled':
      return EXIT_INTERRUPTED;
  }

  if (result.isError || result.subtype !== 'success') return EXIT_GENERAL_ERROR;
  return EXIT_OK;
}
