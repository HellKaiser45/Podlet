#!/usr/bin/env bun
import { boolFlag, listFlag, parseArgv, stringFlag, type FlagSpecs, type ParsedArgs } from './args.ts';
import { AGENTS_HELP, helpFor, MAIN_HELP, MCPS_HELP, RUN_HELP, RUNS_HELP, SESSIONS_HELP, SERVE_HELP, SERVICE_HELP, SKILLS_HELP } from './help.ts';
import { isOutputFormat } from './output.ts';
import { isInteractiveTTY } from './interactive.ts';
import { serveCommand } from './serve.ts';
import { serviceCommand } from './service.ts';
import { resolveApprovalMode, runCommand } from './commands/run.ts';
import { sessionsCommand } from './commands/sessions.ts';
import { runsCommand } from './commands/runs.ts';
import { agentsCommand } from './commands/agents.ts';
import { skillsCommand } from './commands/skills.ts';
import { MCPS_SUBCOMMANDS, mcpsCommand } from './commands/mcps.ts';
import { EXIT_OK, EXIT_USAGE } from './exit.ts';
import pkg from '../package.json';

function stdout(text: string): void {
  process.stdout.write(text);
}
function stderr(text: string): void {
  process.stderr.write(`${text}\n`);
}

function usageError(message: string): number {
  stderr(`error: ${message}`);
  stderr(`Run 'podlet --help' for usage.`);
  return EXIT_USAGE;
}

function parseOrUsage(argv: string[], specs: FlagSpecs): ParsedArgs | number {
  const result = parseArgv(argv, specs);
  if (!result.ok) {
    return usageError(result.error);
  }
  return result.value;
}

const commonSpecs: FlagSpecs = {
  help: { type: 'boolean', alias: 'h' },
  remote: { type: 'string' },
};

export async function main(argv: string[]): Promise<number> {
  if (argv.length === 0) {
    stderr(MAIN_HELP);
    return EXIT_USAGE;
  }

  const first = argv[0];

  if (first === '--help' || first === '-h') {
    stdout(MAIN_HELP);
    return EXIT_OK;
  }
  if (first === '--version') {
    stdout(`podlet ${pkg.version}\n`);
    return EXIT_OK;
  }
  if (first === 'help') {
    stdout(helpFor(argv[1]));
    return EXIT_OK;
  }

  if (first === '--start-ui') {
    return runServe([...argv.slice(1), '--ui']);
  }

  switch (first) {
    case 'serve':
      return runServe(argv.slice(1));
    case 'run':
      return runRun(argv.slice(1));
    case 'sessions':
      return runSessions(argv.slice(1));
    case 'runs':
      return runRuns(argv.slice(1));
    case 'agents':
      return runAgents(argv.slice(1));
    case 'skills':
      return runSkills(argv.slice(1));
    case 'mcps':
      return runMcps(argv.slice(1));
    case 'service':
      return runService(argv.slice(1));
    default:
      if (first.startsWith('-')) return usageError(`Unknown option: ${first}`);
      return usageError(`Unknown command: ${first}`);
  }
}

async function runServe(argv: string[]): Promise<number> {
  const specs: FlagSpecs = {
    ...commonSpecs,
    ui: { type: 'boolean' },
    port: { type: 'string' },
    https: { type: 'boolean' },
    'no-core': { type: 'boolean' },
    'no-open': { type: 'boolean' },
  };
  const parsed = parseOrUsage(argv, specs);
  if (typeof parsed === 'number') return parsed;
  if (boolFlag(parsed, 'help')) {
    stdout(SERVE_HELP);
    return EXIT_OK;
  }
  if (parsed.positionals.length > 0) {
    return usageError(`Unexpected argument: ${parsed.positionals[0]}`);
  }
  const portRaw = stringFlag(parsed, 'port');
  let port: number | undefined;
  if (portRaw !== undefined) {
    port = Number(portRaw);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) {
      return usageError(`Invalid --port: ${portRaw}`);
    }
  }
  const ui = boolFlag(parsed, 'ui');
  // The gateway reads PODLET_HTTPS; setting it here keeps the flag wiring in
  // one place and lets the config field (server.https) still win.
  if (boolFlag(parsed, 'https')) process.env.PODLET_HTTPS = '1';
  await serveCommand({
    ui,
    port,
    noCore: boolFlag(parsed, 'no-core'),
    open: ui && !boolFlag(parsed, 'no-open'),
  });
  return EXIT_OK;
}

async function runService(argv: string[]): Promise<number> {
  const sub = argv[0];
  if (!sub || sub === '--help' || sub === '-h') {
    stdout(SERVICE_HELP);
    return sub ? EXIT_OK : EXIT_USAGE;
  }
  const specs: FlagSpecs = { ...commonSpecs, https: { type: 'boolean' } };
  const parsed = parseOrUsage(argv.slice(1), specs);
  if (typeof parsed === 'number') return parsed;
  if (boolFlag(parsed, 'help')) {
    stdout(SERVICE_HELP);
    return EXIT_OK;
  }
  if (parsed.positionals.length > 0) {
    return usageError(`Unexpected argument: ${parsed.positionals[0]}`);
  }
  return serviceCommand(sub, { https: boolFlag(parsed, 'https') });
}

async function runRun(argv: string[]): Promise<number> {
  const specs: FlagSpecs = {
    ...commonSpecs,
    'output-format': { type: 'string' },
    'approval-mode': { type: 'string' },
    agent: { type: 'string' },
    session: { type: 'string' },
    continue: { type: 'boolean' },
    resume: { type: 'string' },
    timeout: { type: 'string' },
    prompt: { type: 'string', alias: 'p' },
  };
  const parsed = parseOrUsage(argv, specs);
  if (typeof parsed === 'number') return parsed;
  if (boolFlag(parsed, 'help')) {
    stdout(RUN_HELP);
    return EXIT_OK;
  }

  const prompt = (stringFlag(parsed, 'prompt') ?? parsed.positionals.join(' ')).trim();
  if (!prompt) {
    return usageError('run requires a prompt (positional or -p)');
  }

  const outputFormatRaw = stringFlag(parsed, 'output-format') ?? 'text';
  if (!isOutputFormat(outputFormatRaw)) {
    return usageError(`Invalid --output-format: ${outputFormatRaw} (expected text|json|stream-json)`);
  }

  const isTTY = isInteractiveTTY();
  const approval = resolveApprovalMode(stringFlag(parsed, 'approval-mode'), isTTY);
  if ('error' in approval) return usageError(approval.error);

  const sessionFlag = stringFlag(parsed, 'session');
  const resumeFlag = stringFlag(parsed, 'resume');
  if (sessionFlag && resumeFlag && sessionFlag !== resumeFlag) {
    return usageError('--session and --resume disagree; pass only one');
  }
  const sessionId = sessionFlag ?? resumeFlag;
  const continueLatest = boolFlag(parsed, 'continue');
  if (continueLatest && sessionId) {
    return usageError('--continue cannot be combined with --session/--resume');
  }

  const timeoutRaw = stringFlag(parsed, 'timeout');
  let timeoutSecs: number | undefined;
  if (timeoutRaw !== undefined) {
    timeoutSecs = Number(timeoutRaw);
    if (!Number.isFinite(timeoutSecs) || timeoutSecs <= 0) {
      return usageError(`Invalid --timeout: ${timeoutRaw}`);
    }
  }

  return runCommand({
    prompt,
    outputFormat: outputFormatRaw,
    approvalMode: approval.approvalMode,
    agentId: stringFlag(parsed, 'agent'),
    sessionId,
    continueLatest,
    timeoutSecs,
    remote: stringFlag(parsed, 'remote'),
    interactive: approval.interactive,
  });
}

async function runSessions(argv: string[]): Promise<number> {
  const sub = argv[0];
  if (!sub || sub === '--help' || sub === '-h') {
    stdout(SESSIONS_HELP);
    return sub ? EXIT_OK : EXIT_USAGE;
  }
  const specs: FlagSpecs = {
    ...commonSpecs,
    json: { type: 'boolean' },
    out: { type: 'string' },
    'older-than': { type: 'string' },
  };
  const parsed = parseOrUsage(argv.slice(1), specs);
  if (typeof parsed === 'number') return parsed;
  if (boolFlag(parsed, 'help')) {
    stdout(SESSIONS_HELP);
    return EXIT_OK;
  }
  if (!['list', 'show', 'export', 'prune'].includes(sub)) {
    return usageError(`Unknown sessions subcommand: ${sub}`);
  }
  return sessionsCommand(sub, parsed.positionals, {
    json: boolFlag(parsed, 'json'),
    out: stringFlag(parsed, 'out'),
    olderThan: stringFlag(parsed, 'older-than'),
    remote: stringFlag(parsed, 'remote'),
  });
}

async function runRuns(argv: string[]): Promise<number> {
  const sub = argv[0];
  if (!sub || sub === '--help' || sub === '-h') {
    stdout(RUNS_HELP);
    return sub ? EXIT_OK : EXIT_USAGE;
  }
  const specs: FlagSpecs = {
    ...commonSpecs,
    json: { type: 'boolean' },
    session: { type: 'string' },
  };
  const parsed = parseOrUsage(argv.slice(1), specs);
  if (typeof parsed === 'number') return parsed;
  if (boolFlag(parsed, 'help')) {
    stdout(RUNS_HELP);
    return EXIT_OK;
  }
  if (!['list', 'show', 'attach'].includes(sub)) {
    return usageError(`Unknown runs subcommand: ${sub}`);
  }
  return runsCommand(sub, parsed.positionals, {
    session: stringFlag(parsed, 'session'),
    json: boolFlag(parsed, 'json'),
    remote: stringFlag(parsed, 'remote'),
  });
}

async function runAgents(argv: string[]): Promise<number> {
  const sub = argv[0];
  if (!sub || sub === '--help' || sub === '-h') {
    stdout(AGENTS_HELP);
    return sub ? EXIT_OK : EXIT_USAGE;
  }
  const specs: FlagSpecs = {
    ...commonSpecs,
    json: { type: 'boolean' },
  };
  const parsed = parseOrUsage(argv.slice(1), specs);
  if (typeof parsed === 'number') return parsed;
  if (boolFlag(parsed, 'help')) {
    stdout(AGENTS_HELP);
    return EXIT_OK;
  }
  if (sub !== 'list') {
    return usageError(`Unknown agents subcommand: ${sub}`);
  }
  return agentsCommand(sub, parsed.positionals, {
    json: boolFlag(parsed, 'json'),
    remote: stringFlag(parsed, 'remote'),
  });
}

async function runSkills(argv: string[]): Promise<number> {
  const sub = argv[0];
  if (!sub || sub === '--help' || sub === '-h') {
    stdout(SKILLS_HELP);
    return sub ? EXIT_OK : EXIT_USAGE;
  }
  const specs: FlagSpecs = {
    ...commonSpecs,
    json: { type: 'boolean' },
    skill: { type: 'string' },
    list: { type: 'boolean' },
    force: { type: 'boolean' },
  };
  const parsed = parseOrUsage(argv.slice(1), specs);
  if (typeof parsed === 'number') return parsed;
  if (boolFlag(parsed, 'help')) {
    stdout(SKILLS_HELP);
    return EXIT_OK;
  }
  if (!['list', 'add'].includes(sub)) {
    return usageError(`Unknown skills subcommand: ${sub}`);
  }
  return skillsCommand(sub, parsed.positionals, {
    json: boolFlag(parsed, 'json'),
    skill: stringFlag(parsed, 'skill'),
    list: boolFlag(parsed, 'list'),
    force: boolFlag(parsed, 'force'),
  });
}

async function runMcps(argv: string[]): Promise<number> {
  const sub = argv[0];
  if (!sub || sub === '--help' || sub === '-h') {
    stdout(MCPS_HELP);
    return sub ? EXIT_OK : EXIT_USAGE;
  }
  const specs: FlagSpecs = {
    ...commonSpecs,
    json: { type: 'boolean' },
    url: { type: 'string' },
    transport: { type: 'string' },
    header: { type: 'string', repeatable: true },
    command: { type: 'string' },
    arg: { type: 'string', repeatable: true },
    env: { type: 'string', repeatable: true },
    yes: { type: 'boolean', alias: 'y' },
    cascade: { type: 'boolean' },
  };
  const parsed = parseOrUsage(argv.slice(1), specs);
  if (typeof parsed === 'number') return parsed;
  if (boolFlag(parsed, 'help')) {
    stdout(MCPS_HELP);
    return EXIT_OK;
  }
  if (!(MCPS_SUBCOMMANDS as readonly string[]).includes(sub)) {
    return usageError(`Unknown mcps subcommand: ${sub}`);
  }
  return mcpsCommand(sub, parsed.positionals, {
    json: boolFlag(parsed, 'json'),
    remote: stringFlag(parsed, 'remote'),
    url: stringFlag(parsed, 'url'),
    command: stringFlag(parsed, 'command'),
    transport: stringFlag(parsed, 'transport'),
    headers: listFlag(parsed, 'header'),
    args: listFlag(parsed, 'arg'),
    env: listFlag(parsed, 'env'),
    yes: boolFlag(parsed, 'yes'),
    cascade: boolFlag(parsed, 'cascade'),
  });
}

if (import.meta.main) {
  const code = await main(process.argv.slice(2));
  process.exit(code);
}
