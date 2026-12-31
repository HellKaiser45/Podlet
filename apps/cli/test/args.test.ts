import { describe, test, expect } from 'bun:test';
import { boolFlag, listFlag, parseArgv, stringFlag, type FlagSpecs } from '../src/args.ts';
import { resolveApprovalMode } from '../src/commands/run.ts';

const runSpecs: FlagSpecs = {
  'output-format': { type: 'string' },
  'approval-mode': { type: 'string' },
  session: { type: 'string' },
  resume: { type: 'string' },
  continue: { type: 'boolean' },
  agent: { type: 'string' },
  prompt: { type: 'string', alias: 'p' },
  help: { type: 'boolean', alias: 'h' },
};

describe('parseArgv', () => {
  test('parses long flags, inline values, and positionals', () => {
    const res = parseArgv(
      ['--output-format=json', '--agent', 'coder', 'hello', 'world'],
      runSpecs,
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(stringFlag(res.value, 'output-format')).toBe('json');
    expect(stringFlag(res.value, 'agent')).toBe('coder');
    expect(res.value.positionals).toEqual(['hello', 'world']);
  });

  test('parses short aliases and boolean flags', () => {
    const res = parseArgv(['-p', 'do the thing', '--continue'], runSpecs);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(stringFlag(res.value, 'prompt')).toBe('do the thing');
    expect(boolFlag(res.value, 'continue')).toBe(true);
    expect(boolFlag(res.value, 'help')).toBe(false);
  });

  test('--resume maps to the resume flag independently of --session', () => {
    const res = parseArgv(['--resume', 'sess-1'], runSpecs);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(stringFlag(res.value, 'resume')).toBe('sess-1');
    expect(stringFlag(res.value, 'session')).toBeUndefined();
  });

  test('--session maps to the session flag', () => {
    const res = parseArgv(['--session', 'sess-2', '--continue'], runSpecs);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(stringFlag(res.value, 'session')).toBe('sess-2');
    expect(boolFlag(res.value, 'continue')).toBe(true);
  });

  test('-- ends option parsing', () => {
    const res = parseArgv(['--agent', 'a', '--', '--not-a-flag', 'plain'], runSpecs);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.positionals).toEqual(['--not-a-flag', 'plain']);
  });

  test('unknown option is an error', () => {
    const res = parseArgv(['--nope'], runSpecs);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toContain('Unknown option: --nope');
  });

  test('unknown short option is an error', () => {
    const res = parseArgv(['-z'], runSpecs);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toContain('Unknown option: -z');
  });

  test('missing value for a string flag is an error', () => {
    const res = parseArgv(['--agent'], runSpecs);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toContain('requires a value');
  });

  test('value given to a boolean flag is an error', () => {
    const res = parseArgv(['--continue=yes'], runSpecs);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toContain('does not take a value');
  });
});

describe('repeatable flags', () => {
  const specs: FlagSpecs = {
    header: { type: 'string', repeatable: true },
    env: { type: 'string', repeatable: true },
    json: { type: 'boolean' },
  };

  test('collects every occurrence in order', () => {
    const res = parseArgv(['--header', 'A=1', '--header=B=2', '--header', 'C=3'], specs);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(listFlag(res.value, 'header')).toEqual(['A=1', 'B=2', 'C=3']);
    // A value may itself contain '=' — the split is by the parser, not here.
    expect(listFlag(res.value, 'header')[1]).toBe('B=2');
  });

  test('an absent repeatable flag is an empty list', () => {
    const res = parseArgv(['--json'], specs);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(listFlag(res.value, 'env')).toEqual([]);
    expect(boolFlag(res.value, 'json')).toBe(true);
  });

  test('a non-repeatable string flag is not read by listFlag', () => {
    const res = parseArgv(['--env', 'A=1'], specs);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(stringFlag(res.value, 'env')).toBeUndefined();
    expect(listFlag(res.value, 'env')).toEqual(['A=1']);
  });
});

describe('resolveApprovalMode', () => {
  test('leaves approvalMode unset when the flag is absent (gateway config decides)', () => {
    expect(resolveApprovalMode(undefined, true)).toEqual({ approvalMode: undefined, interactive: true });
    expect(resolveApprovalMode(undefined, false)).toEqual({ approvalMode: undefined, interactive: false });
  });

  test('interactive is true only for ask on a TTY', () => {
    expect(resolveApprovalMode('ask', true)).toEqual({ approvalMode: 'ask', interactive: true });
    expect(resolveApprovalMode('ask', false)).toEqual({ approvalMode: 'ask', interactive: false });
    expect(resolveApprovalMode('auto-all', true)).toEqual({ approvalMode: 'auto-all', interactive: false });
    expect(resolveApprovalMode('deny-all', false)).toEqual({ approvalMode: 'deny-all', interactive: false });
  });

  test('rejects unknown modes', () => {
    const res = resolveApprovalMode('yolo', true);
    expect('error' in res).toBe(true);
  });
});
