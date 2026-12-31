import { createInterface } from 'node:readline';
import {
  ensureGateway,
  GatewayError,
  isLoopbackTarget,
  type McpAuthResponse,
  type McpRunningEntry,
  type McpSurfaces,
} from '../client.ts';
import { isInteractiveTTY } from '../interactive.ts';
import { openBrowser } from '../open-browser.ts';
import { EXIT_GENERAL_ERROR, EXIT_OK, EXIT_USAGE } from '../exit.ts';

function stdout(text: string): void {
  process.stdout.write(text);
}
function stderr(text: string): void {
  process.stderr.write(`${text}\n`);
}

export const MCPS_SUBCOMMANDS = [
  'list',
  'show',
  'add',
  'remove',
  'start',
  'stop',
  'auth',
  'resources',
] as const;

export interface McpsFlags {
  json: boolean;
  remote?: string;
  url?: string;
  command?: string;
  transport?: string;
  headers: string[];
  args: string[];
  env: string[];
  yes: boolean;
  cascade: boolean;
}

/** The slice of GatewayClient the mcps commands use — small enough to stub. */
export interface McpsClient {
  listMcps(): Promise<Record<string, unknown>>;
  getMcpConfigErrors(): Promise<Record<string, string>>;
  listRunningMcps(): Promise<Record<string, McpRunningEntry>>;
  getMcp(name: string): Promise<Record<string, unknown>>;
  getMcpResources(name: string): Promise<McpSurfaces>;
  createMcp(name: string, config: Record<string, unknown>): Promise<Record<string, unknown>>;
  deleteMcp(name: string, cascade?: boolean): Promise<Record<string, unknown>>;
  startMcp(name: string): Promise<Record<string, unknown>>;
  stopMcp(name: string): Promise<Record<string, unknown>>;
  authMcp(name: string): Promise<McpAuthResponse>;
}

export interface McpsHandle {
  /** The gateway base URL — decides whether a browser is opened, and what it can reach. */
  url: string;
  client: McpsClient;
}

export interface McpsDeps {
  connect?: (options: { remote?: string }) => Promise<McpsHandle>;
  openBrowser?: (url: string) => void;
}

const defaultConnect = async (options: { remote?: string }): Promise<McpsHandle> => {
  const handle = await ensureGateway({ remote: options.remote });
  return { url: handle.url, client: handle.client };
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/**
 * The transport a stored entry resolves to, normalized exactly like the
 * gateway's `normalizeMcpConfig`: `command` implies stdio, a bare `url` means
 * sse, `http` has to be written out (`streamable-http` and its variants are
 * aliases). `unknown` covers an entry the gateway rejects.
 */
export function normalizeTransport(raw: unknown): 'stdio' | 'http' | 'sse' | 'unknown' {
  if (!isPlainObject(raw)) return 'unknown';
  const hasCommand = 'command' in raw;
  const hasUrl = 'url' in raw;
  if (hasCommand === hasUrl) return 'unknown';

  const resolved = normalizeType(raw.type);
  if (resolved === 'invalid') return 'unknown';
  if (resolved !== undefined) {
    if (resolved === 'stdio') return hasCommand ? 'stdio' : 'unknown';
    return hasUrl ? resolved : 'unknown';
  }
  return hasCommand ? 'stdio' : 'sse';
}

/** The transport keywords the gateway accepts, or undefined when `type` is absent. */
function normalizeType(rawType: unknown): 'stdio' | 'http' | 'sse' | 'invalid' | undefined {
  if (rawType === undefined || rawType === null) return undefined;
  if (typeof rawType !== 'string') return 'invalid';
  const normalized = rawType.trim().toLowerCase();
  if (normalized === 'stdio') return 'stdio';
  if (normalized === 'sse') return 'sse';
  if (HTTP_TYPE_ALIASES.has(normalized)) return 'http';
  return 'invalid';
}

const HTTP_TYPE_ALIASES = new Set(['http', 'streamable-http', 'streamablehttp', 'streamable_http']);

export type KeyValueOutcome =
  | { ok: true; value: Record<string, string> }
  | { ok: false; error: string };

/**
 * Parses repeatable `K=V` flags. The split happens on the FIRST `=`, so a
 * value may contain more of them (`--header Authorization=Bearer a=b`).
 */
export function parseKeyValueFlags(values: string[], flag: string): KeyValueOutcome {
  const out: Record<string, string> = {};
  for (const entry of values) {
    const eq = entry.indexOf('=');
    if (eq < 0) {
      return { ok: false, error: `--${flag} expects KEY=VALUE, got "${entry}"` };
    }
    const key = entry.slice(0, eq).trim();
    const value = entry.slice(eq + 1);
    if (key === '') {
      return { ok: false, error: `--${flag} expects KEY=VALUE with a non-empty key, got "${entry}"` };
    }
    out[key] = value;
  }
  return { ok: true, value: out };
}

export type McpConfigOutcome =
  | { ok: true; config: Record<string, unknown> }
  | { ok: false; error: string };

/**
 * Builds the config body `POST /api/mcps` takes, from the `add` flags. Only the
 * keys the gateway's body schema declares are ever produced.
 */
export function buildMcpConfig(flags: {
  url?: string;
  command?: string;
  transport?: string;
  headers?: string[];
  args?: string[];
  env?: string[];
}): McpConfigOutcome {
  const url = flags.url?.trim();
  const command = flags.command?.trim();
  const headers = flags.headers ?? [];
  const args = flags.args ?? [];
  const env = flags.env ?? [];

  if (url && command) {
    return {
      ok: false,
      error: 'a server is either remote (--url) or stdio (--command), not both',
    };
  }
  if (!url && !command) {
    return {
      ok: false,
      error: 'mcps add requires either --url URL (remote server) or --command CMD (stdio server)',
    };
  }

  if (url) {
    if (args.length > 0 || env.length > 0) {
      return { ok: false, error: '--arg and --env only apply to a stdio server (--command)' };
    }
    const transport = (flags.transport ?? 'sse').trim().toLowerCase();
    if (transport !== 'sse' && transport !== 'http') {
      return {
        ok: false,
        error: `--transport must be "sse" or "http" (got ${JSON.stringify(flags.transport)})`,
      };
    }
    const parsedHeaders = parseKeyValueFlags(headers, 'header');
    if (!parsedHeaders.ok) return parsedHeaders;
    const config: Record<string, unknown> = { type: transport, url };
    if (Object.keys(parsedHeaders.value).length > 0) config.headers = parsedHeaders.value;
    return { ok: true, config };
  }

  if (headers.length > 0) {
    return { ok: false, error: '--header only applies to a remote server (--url)' };
  }
  const parsedEnv = parseKeyValueFlags(env, 'env');
  if (!parsedEnv.ok) return parsedEnv;
  const config: Record<string, unknown> = { command: command as string };
  if (args.length > 0) config.args = [...args];
  if (Object.keys(parsedEnv.value).length > 0) config.env = parsedEnv.value;
  return { ok: true, config };
}

/** `command` + its args, or the `url`, or the running instance's url. */
function describeTarget(config: unknown, running?: McpRunningEntry): string {
  if (isPlainObject(config)) {
    if (typeof config.url === 'string' && config.url.length > 0) return config.url;
    if (typeof config.command === 'string' && config.command.length > 0) {
      const args = asArray(config.args).filter((a): a is string => typeof a === 'string');
      return [config.command, ...args].join(' ');
    }
  }
  return running?.url ?? '';
}

function statusOf(running: unknown, error: unknown): 'running' | 'stopped' | 'invalid' {
  if (typeof error === 'string' && error.length > 0) return 'invalid';
  return running ? 'running' : 'stopped';
}

/** One `mcps list` row: name, transport, status, tool count, target. */
export function formatMcpListRow(
  name: string,
  config: unknown,
  running: McpRunningEntry | undefined,
  error: string | undefined,
): string {
  const transport = normalizeTransport(config);
  const status = statusOf(running, error);
  const parts = [name, transport, status];
  if (status === 'running' && running) parts.push(`tools=${asArray(running.tools).length}`);
  const target = status === 'invalid' && error ? error : describeTarget(config, running);
  if (target) parts.push(target);
  return parts.join('  ');
}

function normalizeSurfaces(raw: unknown): McpSurfaces {
  const record = isPlainObject(raw) ? raw : {};
  return {
    resources: asArray(record.resources),
    resourceTemplates: asArray(record.resourceTemplates),
    prompts: asArray(record.prompts),
  };
}

/** Resource/prompt entries carry whatever the server advertised; prefer the readable bits. */
export function formatSurfaceItem(item: unknown): string {
  if (typeof item === 'string') return item;
  if (!isPlainObject(item)) return JSON.stringify(item ?? null);
  const name = typeof item.name === 'string' ? item.name : undefined;
  const uri = typeof item.uri === 'string' ? item.uri : undefined;
  const description = typeof item.description === 'string' ? item.description : undefined;
  const primary = name ?? uri;
  const secondary = uri && uri !== primary ? uri : undefined;
  const parts = [primary, secondary, description].filter(
    (part): part is string => typeof part === 'string' && part.length > 0,
  );
  return parts.length > 0 ? parts.join('  ') : JSON.stringify(item);
}

function printSurfaceGroup(title: string, items: unknown[]): void {
  stdout(`${title} (${items.length})${items.length === 0 ? ': none' : ':'}\n`);
  for (const item of items) stdout(`  ${formatSurfaceItem(item)}\n`);
}

function printSurfaces(surfaces: McpSurfaces): void {
  printSurfaceGroup('Resources', surfaces.resources);
  printSurfaceGroup('Resource templates', surfaces.resourceTemplates);
  printSurfaceGroup('Prompts', surfaces.prompts);
}

function askYesNo(question: string): Promise<boolean> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    let answered = false;
    const finish = (value: boolean) => {
      if (answered) return;
      answered = true;
      rl.close();
      resolve(value);
    };
    rl.once('close', () => finish(false));
    rl.question(question, (answer) => finish(/^y(es)?$/i.test(answer.trim())));
  });
}

function referencedAgents(data: unknown): string[] {
  if (!isPlainObject(data)) return [];
  const refs = data.referencedBy;
  if (!Array.isArray(refs)) return [];
  return refs.filter((id): id is string => typeof id === 'string');
}

function isNotFound(err: unknown): boolean {
  return err instanceof GatewayError && err.status === 404;
}

export async function mcpsCommand(
  sub: string,
  positionals: string[],
  flags: McpsFlags,
  deps: McpsDeps = {},
): Promise<number> {
  const connect = deps.connect ?? defaultConnect;
  const open = deps.openBrowser ?? openBrowser;

  try {
    switch (sub) {
      case 'list':
        return await listMcps(connect, flags);
      case 'show':
        return await showMcp(connect, positionals, flags);
      case 'add':
        return await addMcp(connect, positionals, flags);
      case 'remove':
        return await removeMcp(connect, positionals, flags);
      case 'start':
        return await startMcp(connect, positionals, flags);
      case 'stop':
        return await stopMcp(connect, positionals, flags);
      case 'auth':
        return await authMcp(connect, positionals, flags, open);
      case 'resources':
        return await resourcesMcp(connect, positionals, flags);
      default:
        stderr(`Usage error: unknown mcps subcommand: ${sub}`);
        return EXIT_USAGE;
    }
  } catch (err) {
    stderr(err instanceof Error ? err.message : String(err));
    return EXIT_GENERAL_ERROR;
  }
}

type Connect = (options: { remote?: string }) => Promise<McpsHandle>;

async function listMcps(connect: Connect, flags: McpsFlags): Promise<number> {
  const { client } = await connect({ remote: flags.remote });
  const [all, running, errors] = await Promise.all([
    client.listMcps(),
    client.listRunningMcps(),
    client.getMcpConfigErrors(),
  ]);

  const names = Object.keys(all ?? {}).sort();

  if (flags.json) {
    const rows = names.map((name) => {
      const row: Record<string, unknown> = { name, config: (all ?? {})[name] };
      const entry = (running ?? {})[name];
      if (entry) row.running = entry;
      const error = (errors ?? {})[name];
      if (error) row.error = error;
      return row;
    });
    stdout(JSON.stringify(rows, null, 2) + '\n');
    return EXIT_OK;
  }

  for (const name of names) {
    stdout(formatMcpListRow(name, (all ?? {})[name], (running ?? {})[name], (errors ?? {})[name]) + '\n');
  }
  return EXIT_OK;
}

async function showMcp(connect: Connect, positionals: string[], flags: McpsFlags): Promise<number> {
  const name = positionals[0];
  if (!name) {
    stderr('Usage error: mcps show requires a <name>');
    return EXIT_USAGE;
  }

  const { client } = await connect({ remote: flags.remote });

  let data: Record<string, unknown>;
  try {
    data = await client.getMcp(name);
  } catch (err) {
    if (isNotFound(err)) {
      stderr(`MCP server "${name}" not found.`);
      return EXIT_GENERAL_ERROR;
    }
    throw err;
  }

  // GET /api/mcps/:name merges the server name into the stored config.
  const { name: _merged, ...config } = data ?? {};

  const [errors, running] = await Promise.all([
    client.getMcpConfigErrors().catch(() => ({}) as Record<string, string>),
    client.listRunningMcps().catch(() => ({}) as Record<string, McpRunningEntry>),
  ]);
  const error = (errors ?? {})[name];
  const entry = (running ?? {})[name];

  let surfaces: McpSurfaces | undefined;
  if (entry) {
    // A server that stopped between the two calls reads as "no surfaces yet".
    surfaces = await client
      .getMcpResources(name)
      .then(normalizeSurfaces)
      .catch(() => undefined);
  }

  const transport = normalizeTransport(config);
  const status = statusOf(entry, error);

  if (flags.json) {
    const out: Record<string, unknown> = { name, config };
    if (error) out.error = error;
    if (entry) {
      out.running = entry;
      if (surfaces) {
        out.resources = surfaces.resources;
        out.resourceTemplates = surfaces.resourceTemplates;
        out.prompts = surfaces.prompts;
      }
    }
    stdout(JSON.stringify(out, null, 2) + '\n');
    return EXIT_OK;
  }

  stdout(`MCP server ${name}\n`);
  stdout(`Transport: ${transport}\n`);
  stdout(`Status: ${status}\n`);
  const target = describeTarget(config, entry);
  if (target) stdout(`Target: ${target}\n`);
  stdout(`Config:\n${JSON.stringify(config, null, 2)}\n`);
  if (error) stdout(`Config error: ${error}\n`);

  if (entry) {
    const tools = asArray(entry.tools).filter((tool): tool is string => typeof tool === 'string');
    const counts = entry.counts ?? { resources: 0, resourceTemplates: 0, prompts: 0 };
    stdout(`Kind: ${entry.kind}\n`);
    stdout(`Authed: ${entry.authed ? 'yes' : 'no'}\n`);
    if (entry.url) stdout(`URL: ${entry.url}\n`);
    stdout(`Tools (${tools.length})${tools.length === 0 ? ': none' : ':'}\n`);
    for (const tool of tools) stdout(`  ${tool}\n`);
    stdout(
      `Surfaces: ${counts.resources} resources, ${counts.resourceTemplates} resource templates, ${counts.prompts} prompts\n`,
    );
    if (surfaces) printSurfaces(surfaces);
  }

  return EXIT_OK;
}

async function addMcp(connect: Connect, positionals: string[], flags: McpsFlags): Promise<number> {
  const name = positionals[0];
  if (!name) {
    stderr('Usage error: mcps add requires a <name>');
    return EXIT_USAGE;
  }

  const built = buildMcpConfig({
    url: flags.url,
    command: flags.command,
    transport: flags.transport,
    headers: flags.headers,
    args: flags.args,
    env: flags.env,
  });
  if (!built.ok) {
    stderr(`Usage error: ${built.error}`);
    return EXIT_USAGE;
  }

  const { client } = await connect({ remote: flags.remote });
  const created = await client.createMcp(name, built.config);

  if (flags.json) {
    stdout(JSON.stringify(created, null, 2) + '\n');
  } else {
    stdout(`added ${name} (${normalizeTransport(built.config)})\n`);
  }
  return EXIT_OK;
}

async function removeMcp(connect: Connect, positionals: string[], flags: McpsFlags): Promise<number> {
  const name = positionals[0];
  if (!name) {
    stderr('Usage error: mcps remove requires a <name>');
    return EXIT_USAGE;
  }

  if (!flags.yes) {
    if (!isInteractiveTTY()) {
      stderr(`Usage error: mcps remove ${name} needs --yes when no one can answer a prompt`);
      return EXIT_USAGE;
    }
    if (!(await askYesNo(`Remove MCP server "${name}"? [y/N] `))) {
      stderr('Aborted.');
      return EXIT_GENERAL_ERROR;
    }
  }

  const { client } = await connect({ remote: flags.remote });

  try {
    const removed = await client.deleteMcp(name, flags.cascade);
    if (flags.json) {
      stdout(JSON.stringify(removed, null, 2) + '\n');
    } else {
      stdout(`removed ${name}\n`);
    }
    return EXIT_OK;
  } catch (err) {
    if (err instanceof GatewayError && err.status === 409) {
      stderr(err.message);
      const refs = referencedAgents(err.data);
      if (refs.length > 0) {
        stderr('Referenced by agents:');
        for (const agentId of refs) stderr(`  ${agentId}`);
      }
      stderr(`Detach it from those agents with: podlet mcps remove ${name} --cascade`);
      return EXIT_GENERAL_ERROR;
    }
    throw err;
  }
}

async function startMcp(connect: Connect, positionals: string[], flags: McpsFlags): Promise<number> {
  const name = positionals[0];
  if (!name) {
    stderr('Usage error: mcps start requires a <name>');
    return EXIT_USAGE;
  }

  const { client } = await connect({ remote: flags.remote });

  try {
    const started = await client.startMcp(name);
    if (flags.json) {
      stdout(JSON.stringify(started, null, 2) + '\n');
    } else {
      stdout(`started ${name}\n`);
    }
    return EXIT_OK;
  } catch (err) {
    if (err instanceof GatewayError && err.status === 401) {
      stderr(`MCP server "${name}" requires authorization.`);
      stderr(`Authorize it with: podlet mcps auth ${name}`);
      return EXIT_GENERAL_ERROR;
    }
    throw err;
  }
}

async function stopMcp(connect: Connect, positionals: string[], flags: McpsFlags): Promise<number> {
  const name = positionals[0];
  if (!name) {
    stderr('Usage error: mcps stop requires a <name>');
    return EXIT_USAGE;
  }

  const { client } = await connect({ remote: flags.remote });

  try {
    const stopped = await client.stopMcp(name);
    if (flags.json) {
      stdout(JSON.stringify(stopped, null, 2) + '\n');
    } else {
      stdout(`stopped ${name}\n`);
    }
    return EXIT_OK;
  } catch (err) {
    if (isNotFound(err)) {
      stderr(`MCP server "${name}" is not running.`);
      return EXIT_GENERAL_ERROR;
    }
    throw err;
  }
}

async function authMcp(
  connect: Connect,
  positionals: string[],
  flags: McpsFlags,
  open: (url: string) => void,
): Promise<number> {
  const name = positionals[0];
  if (!name) {
    stderr('Usage error: mcps auth requires a <name>');
    return EXIT_USAGE;
  }

  const { client, url: gatewayUrl } = await connect({ remote: flags.remote });
  const result = (await client.authMcp(name)) ?? {};

  if (result.authorized === true) {
    stdout(`MCP server "${name}" is authorized.\n`);
    return EXIT_OK;
  }

  const authorizeUrl = typeof result.authorizeUrl === 'string' ? result.authorizeUrl : '';
  if (authorizeUrl === '') {
    stderr(`The gateway did not return an authorization URL for "${name}".`);
    return EXIT_GENERAL_ERROR;
  }

  stdout(`${authorizeUrl}\n`);

  // The OAuth callback is a route on the gateway itself, so the browser has to
  // be able to reach the gateway host — a loopback gateway on this machine can
  // open a browser, a remote one cannot be opened for you.
  if (isLoopbackTarget(gatewayUrl)) {
    open(authorizeUrl);
    stderr('Opened the authorization URL in your browser.');
  } else {
    stderr(
      `Open the URL above in a browser. The callback is served by the gateway at ${gatewayUrl}, ` +
        `so the browser must be able to reach that host (use the gateway's LAN or public ` +
        `URL with --remote if it cannot).`,
    );
  }
  return EXIT_OK;
}

async function resourcesMcp(connect: Connect, positionals: string[], flags: McpsFlags): Promise<number> {
  const name = positionals[0];
  if (!name) {
    stderr('Usage error: mcps resources requires a <name>');
    return EXIT_USAGE;
  }

  const { client } = await connect({ remote: flags.remote });

  let surfaces: McpSurfaces;
  try {
    surfaces = normalizeSurfaces(await client.getMcpResources(name));
  } catch (err) {
    if (isNotFound(err)) {
      const message = err instanceof Error ? err.message : String(err);
      if (/not running/i.test(message)) {
        stderr(`MCP server "${name}" is not running. Start it with: podlet mcps start ${name}`);
      } else {
        stderr(`MCP server "${name}" not found.`);
      }
      return EXIT_GENERAL_ERROR;
    }
    throw err;
  }

  if (flags.json) {
    stdout(
      JSON.stringify(
        {
          name,
          resources: surfaces.resources,
          resourceTemplates: surfaces.resourceTemplates,
          prompts: surfaces.prompts,
        },
        null,
        2,
      ) + '\n',
    );
    return EXIT_OK;
  }

  stdout(`MCP server ${name}\n`);
  printSurfaces(surfaces);
  return EXIT_OK;
}
