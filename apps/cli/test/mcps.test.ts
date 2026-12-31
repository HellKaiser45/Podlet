import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { main } from '../src/index.ts';
import { GatewayError } from '../src/client.ts';
import {
  buildMcpConfig,
  formatMcpListRow,
  formatSurfaceItem,
  mcpsCommand,
  normalizeTransport,
  parseKeyValueFlags,
  type McpsClient,
  type McpsFlags,
} from '../src/commands/mcps.ts';

interface Captured {
  code: number;
  stdout: string;
  stderr: string;
}

async function capture(fn: () => Promise<number>): Promise<Captured> {
  let out = '';
  let err = '';
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  (process.stdout as any).write = (chunk: any) => {
    out += String(chunk);
    return true;
  };
  (process.stderr as any).write = (chunk: any) => {
    err += String(chunk);
    return true;
  };
  try {
    const code = await fn();
    return { code, stdout: out, stderr: err };
  } finally {
    (process.stdout as any).write = origOut;
    (process.stderr as any).write = origErr;
  }
}

function runCli(argv: string[]): Promise<Captured> {
  return capture(() => main(argv));
}

function stubClient(overrides: Partial<McpsClient> = {}): McpsClient {
  return {
    listMcps: async () => ({}),
    getMcpConfigErrors: async () => ({}),
    listRunningMcps: async () => ({}),
    getMcp: async () => {
      throw new GatewayError(404, 'MCP not found');
    },
    getMcpResources: async () => {
      throw new GatewayError(404, 'MCP not running');
    },
    createMcp: async (name, config) => ({ name, ...config }),
    deleteMcp: async () => ({ success: true }),
    startMcp: async () => ({ success: true }),
    stopMcp: async () => ({ success: true }),
    authMcp: async () => ({ authorized: true }),
    ...overrides,
  };
}

const GATEWAY_URL = 'http://127.0.0.1:3000';

function flags(overrides: Partial<McpsFlags> = {}): McpsFlags {
  return {
    json: false,
    headers: [],
    args: [],
    env: [],
    yes: false,
    cascade: false,
    ...overrides,
  };
}

function runMcps(
  sub: string,
  positionals: string[],
  flagOverrides: Partial<McpsFlags> = {},
  clientOverrides: Partial<McpsClient> = {},
  gatewayUrl: string = GATEWAY_URL,
): Promise<Captured> {
  return capture(() =>
    mcpsCommand(sub, positionals, flags(flagOverrides), {
      connect: async () => ({ url: gatewayUrl, client: stubClient(clientOverrides) }),
    }),
  );
}

describe('parseKeyValueFlags', () => {
  test('parses K=V pairs, including a value containing "="', () => {
    const res = parseKeyValueFlags(
      ['Authorization=Bearer abc=def', 'X-Tenant=acme', 'Empty='],
      'header',
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value).toEqual({
      Authorization: 'Bearer abc=def',
      'X-Tenant': 'acme',
      Empty: '',
    });
  });

  test('last occurrence of a key wins', () => {
    const res = parseKeyValueFlags(['K=one', 'K=two'], 'env');
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value).toEqual({ K: 'two' });
  });

  test('a pair without "=" or with an empty key is an error', () => {
    expect(parseKeyValueFlags(['nope'], 'header').ok).toBe(false);
    expect(parseKeyValueFlags(['=value'], 'header').ok).toBe(false);
    const res = parseKeyValueFlags(['nope'], 'header');
    if (res.ok) return;
    expect(res.error).toContain('KEY=VALUE');
    expect(res.error).toContain('--header');
  });

  test('no pairs yields an empty map', () => {
    const res = parseKeyValueFlags([], 'header');
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value).toEqual({});
  });
});

describe('buildMcpConfig', () => {
  test('remote form defaults to the sse transport', () => {
    const res = buildMcpConfig({ url: 'https://mcp.internal.example/sse' });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.config).toEqual({ type: 'sse', url: 'https://mcp.internal.example/sse' });
  });

  test('remote form takes --transport http and repeatable --header K=V', () => {
    const res = buildMcpConfig({
      url: 'https://mcp.linear.app/mcp',
      transport: 'http',
      headers: ['Authorization=Bearer tok=en1', 'X-Tenant=acme'],
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.config).toEqual({
      type: 'http',
      url: 'https://mcp.linear.app/mcp',
      headers: { Authorization: 'Bearer tok=en1', 'X-Tenant': 'acme' },
    });
  });

  test('stdio form carries command, args and env', () => {
    const res = buildMcpConfig({
      command: 'bunx',
      args: ['@upstash/context7-mcp', '--flag'],
      env: ['TOKEN=a=b', 'DEBUG=1'],
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.config).toEqual({
      command: 'bunx',
      args: ['@upstash/context7-mcp', '--flag'],
      env: { TOKEN: 'a=b', DEBUG: '1' },
    });
  });

  test('stdio form without extras omits args and env', () => {
    const res = buildMcpConfig({ command: 'npx' });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.config).toEqual({ command: 'npx' });
  });

  test('--url and --command together is an error', () => {
    const res = buildMcpConfig({ url: 'https://x/y', command: 'npx' });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toContain('not both');
  });

  test('neither --url nor --command is an error', () => {
    const res = buildMcpConfig({});
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toContain('--url');
    expect(res.error).toContain('--command');
  });

  test('an unknown --transport is an error', () => {
    const res = buildMcpConfig({ url: 'https://x/y', transport: 'grpc' });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toContain('--transport');
  });

  test('stdio-only and remote-only flags are rejected on the other family', () => {
    const withHeader = buildMcpConfig({ command: 'npx', headers: ['A=b'] });
    expect(withHeader.ok).toBe(false);
    const withArg = buildMcpConfig({ url: 'https://x/y', args: ['--flag'] });
    expect(withArg.ok).toBe(false);
  });
});

describe('normalizeTransport', () => {
  test('command implies stdio, a bare url means sse, http is written out', () => {
    expect(normalizeTransport({ command: 'npx' })).toBe('stdio');
    expect(normalizeTransport({ url: 'https://x/sse' })).toBe('sse');
    expect(normalizeTransport({ url: 'https://x/sse', type: 'sse' })).toBe('sse');
    expect(normalizeTransport({ url: 'https://x', type: 'http' })).toBe('http');
    expect(normalizeTransport({ url: 'https://x', type: 'Streamable-HTTP' })).toBe('http');
    expect(normalizeTransport({ url: 'https://x', type: 'streamable_http' })).toBe('http');
  });

  test('contradictory or unknown entries resolve to unknown', () => {
    expect(normalizeTransport({ url: 'https://x', command: 'npx' })).toBe('unknown');
    expect(normalizeTransport({})).toBe('unknown');
    expect(normalizeTransport({ url: 'https://x', type: 'stdio' })).toBe('unknown');
    expect(normalizeTransport({ command: 'npx', type: 'http' })).toBe('unknown');
    expect(normalizeTransport({ url: 'https://x', type: 'carrier-pigeon' })).toBe('unknown');
    expect(normalizeTransport(null)).toBe('unknown');
  });
});

describe('formatMcpListRow / formatSurfaceItem', () => {
  test('row shows name, transport, status, tool count and target', () => {
    const row = formatMcpListRow(
      'context7',
      { command: 'bunx', args: ['@upstash/context7-mcp'] },
      { tools: ['a', 'b'], kind: 'stdio', authed: false, counts: { resources: 0, resourceTemplates: 0, prompts: 0 } },
      undefined,
    );
    expect(row).toBe('context7  stdio  running  tools=2  bunx @upstash/context7-mcp');
  });

  test('stopped row has no tool count; invalid row carries the error', () => {
    expect(formatMcpListRow('linear', { type: 'http', url: 'https://mcp.linear.app/mcp' }, undefined, undefined)).toBe(
      'linear  http  stopped  https://mcp.linear.app/mcp',
    );
    expect(formatMcpListRow('broken', { url: 'https://x' }, undefined, 'MCP server "broken" has "url": nope')).toBe(
      'broken  sse  invalid  MCP server "broken" has "url": nope',
    );
  });

  test('surface items prefer name/uri/description over raw JSON', () => {
    expect(formatSurfaceItem({ name: 'doc', uri: 'file://a', description: 'a doc' })).toBe(
      'doc  file://a  a doc',
    );
    expect(formatSurfaceItem({ uri: 'file://a' })).toBe('file://a');
    expect(formatSurfaceItem({ name: 'p' })).toBe('p');
    expect(formatSurfaceItem('plain')).toBe('plain');
    expect(formatSurfaceItem({ weird: true })).toBe('{"weird":true}');
  });
});

describe('podlet mcps add (argument parsing through main)', () => {
  test('--url with --command is a usage error', async () => {
    const res = await runCli(['mcps', 'add', 'srv', '--url', 'https://x/y', '--command', 'npx']);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain('not both');
    expect(res.stdout).toBe('');
  });

  test('neither --url nor --command is a usage error', async () => {
    const res = await runCli(['mcps', 'add', 'srv']);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain('--url URL');
    expect(res.stderr).toContain('--command CMD');
  });

  test('a missing name is a usage error', async () => {
    const res = await runCli(['mcps', 'add', '--command', 'npx']);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain('<name>');
  });

  test('repeatable --header/--arg/--env and --transport are accepted by the parser', async () => {
    // Reaches the transport validation, which proves every flag parsed.
    const res = await runCli([
      'mcps',
      'add',
      'srv',
      '--url',
      'https://x/mcp',
      '--transport',
      'grpc',
      '--header',
      'A=b=c',
      '--header',
      'C=d',
    ]);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain('--transport');
  });

  test('an unknown flag is a usage error', async () => {
    const res = await runCli(['mcps', 'add', 'srv', '--url', 'https://x/y', '--nope']);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain('Unknown option: --nope');
  });

  test('an unknown subcommand is a usage error', async () => {
    const res = await runCli(['mcps', 'nope']);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain('Unknown mcps subcommand: nope');
  });

  test('mcps with no subcommand prints the help with exit 2', async () => {
    const res = await runCli(['mcps']);
    expect(res.code).toBe(2);
    expect(res.stdout).toContain('podlet mcps list');
  });

  test('add posts the built config and prints the result', async () => {
    let sent: Record<string, unknown> | undefined;
    const res = await runMcps('add', ['linear'], { url: 'https://mcp.linear.app/mcp', transport: 'http', headers: ['X-Tenant=acme'] }, {
      createMcp: async (_name, config) => {
        sent = config;
        return { name: 'linear', ...config };
      },
    });
    expect(res.code).toBe(0);
    expect(sent).toEqual({ type: 'http', url: 'https://mcp.linear.app/mcp', headers: { 'X-Tenant': 'acme' } });
    expect(res.stdout).toBe('added linear (http)\n');
  });

  test('add --json prints the gateway response', async () => {
    const res = await runMcps('add', ['ctx'], { command: 'npx', args: ['-y', 'ctx'], json: true });
    expect(res.code).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual({ name: 'ctx', command: 'npx', args: ['-y', 'ctx'] });
  });
});

describe('podlet mcps list', () => {
  const ALL = {
    linear: { type: 'http', url: 'https://mcp.linear.app/mcp' },
    context7: { command: 'bunx', args: ['@upstash/context7-mcp'] },
    broken: { url: 'not a url' },
  };
  const RUNNING = {
    context7: {
      tools: ['resolve-library-id', 'query-docs'],
      kind: 'stdio' as const,
      authed: false,
      counts: { resources: 1, resourceTemplates: 0, prompts: 0 },
    },
  };
  const ERRORS = { broken: 'MCP server "broken" has "url": expected an http or https URL.' };

  test('prints one row per server, one per sorted name', async () => {
    const res = await runMcps('list', [], {}, {
      listMcps: async () => ALL,
      listRunningMcps: async () => RUNNING,
      getMcpConfigErrors: async () => ERRORS,
    });
    expect(res.code).toBe(0);
    expect(res.stderr).toBe('');
    expect(res.stdout.split('\n').filter((l) => l.length > 0)).toEqual([
      'broken  sse  invalid  MCP server "broken" has "url": expected an http or https URL.',
      'context7  stdio  running  tools=2  bunx @upstash/context7-mcp',
      'linear  http  stopped  https://mcp.linear.app/mcp',
    ]);
  });

  test('--json prints { name, config, running?, error? } per server in a stable key order', async () => {
    const res = await runMcps('list', [], { json: true }, {
      listMcps: async () => ALL,
      listRunningMcps: async () => RUNNING,
      getMcpConfigErrors: async () => ERRORS,
    });
    expect(res.code).toBe(0);
    const rows = JSON.parse(res.stdout) as Array<Record<string, unknown>>;
    expect(rows.map((r) => r.name)).toEqual(['broken', 'context7', 'linear']);
    expect(Object.keys(rows[0])).toEqual(['name', 'config', 'error']);
    expect(Object.keys(rows[1])).toEqual(['name', 'config', 'running']);
    expect(Object.keys(rows[2])).toEqual(['name', 'config']);
    expect(rows[1].config).toEqual({ command: 'bunx', args: ['@upstash/context7-mcp'] });
    expect((rows[1].running as { tools: string[] }).tools).toEqual(['resolve-library-id', 'query-docs']);
  });

  test('an empty config prints nothing', async () => {
    const res = await runMcps('list', []);
    expect(res.code).toBe(0);
    expect(res.stdout).toBe('');
  });

  test('a gateway failure exits 1 with the message on stderr', async () => {
    const res = await runMcps('list', [], {}, {
      listMcps: async () => {
        throw new GatewayError(500, 'boom');
      },
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain('boom');
  });
});

describe('podlet mcps show', () => {
  const CONFIG = {
    name: 'internal',
    url: 'https://mcp.internal.example/sse',
    headers: { Authorization: 'Bearer ${INTERNAL_MCP_TOKEN}' },
  };
  const RUNNING = {
    internal: {
      tools: ['search'],
      kind: 'sse' as const,
      authed: true,
      url: 'https://mcp.internal.example/sse',
      counts: { resources: 1, resourceTemplates: 2, prompts: 1 },
    },
  };
  const SURFACES = {
    resources: [{ name: 'doc', uri: 'file://doc' }],
    resourceTemplates: [{ name: 'tpl', uriTemplate: 'file://{id}' }],
    prompts: [{ name: 'greet', description: 'say hi' }],
  };

  test('prints the raw config with placeholders intact, plus the running state', async () => {
    const res = await runMcps('show', ['internal'], {}, {
      getMcp: async () => CONFIG,
      listRunningMcps: async () => RUNNING,
      getMcpResources: async () => SURFACES,
    });
    expect(res.code).toBe(0);
    expect(res.stdout).toContain('MCP server internal');
    expect(res.stdout).toContain('Transport: sse');
    expect(res.stdout).toContain('Status: running');
    // The placeholder is never resolved client-side.
    expect(res.stdout).toContain('Bearer ${INTERNAL_MCP_TOKEN}');
    expect(res.stdout).toContain('Kind: sse');
    expect(res.stdout).toContain('Authed: yes');
    expect(res.stdout).toContain('Tools (1):');
    expect(res.stdout).toContain('  search');
    expect(res.stdout).toContain(
      'Surfaces: 1 resources, 2 resource templates, 1 prompts',
    );
    expect(res.stdout).toContain('Resources (1):');
    expect(res.stdout).toContain('  doc  file://doc');
    expect(res.stdout).toContain('Resource templates (1):');
    expect(res.stdout).toContain('Prompts (1):');
    expect(res.stdout).toContain('  greet  say hi');
  });

  test('--json shape is name, config, error?, running, resources, resourceTemplates, prompts', async () => {
    const res = await runMcps('show', ['internal'], { json: true }, {
      getMcp: async () => CONFIG,
      listRunningMcps: async () => RUNNING,
      getMcpResources: async () => SURFACES,
    });
    expect(res.code).toBe(0);
    const parsed = JSON.parse(res.stdout) as Record<string, unknown>;
    expect(Object.keys(parsed)).toEqual([
      'name',
      'config',
      'running',
      'resources',
      'resourceTemplates',
      'prompts',
    ]);
    expect(parsed.config).toEqual({
      url: 'https://mcp.internal.example/sse',
      headers: { Authorization: 'Bearer ${INTERNAL_MCP_TOKEN}' },
    });
    expect(parsed.resources).toEqual(SURFACES.resources);
    expect(parsed.prompts).toEqual(SURFACES.prompts);
  });

  test('a config error is reported and the status is invalid', async () => {
    const res = await runMcps('show', ['broken'], {}, {
      getMcp: async () => ({ name: 'broken', url: 'nope' }),
      getMcpConfigErrors: async () => ({ broken: 'MCP server "broken" has "url": bad' }),
    });
    expect(res.code).toBe(0);
    expect(res.stdout).toContain('Status: invalid');
    expect(res.stdout).toContain('Config error: MCP server "broken" has "url": bad');
  });

  test('a stopped server prints no running block', async () => {
    const res = await runMcps('show', ['linear'], {}, {
      getMcp: async () => ({ name: 'linear', type: 'http', url: 'https://mcp.linear.app/mcp' }),
    });
    expect(res.code).toBe(0);
    expect(res.stdout).toContain('Status: stopped');
    expect(res.stdout).not.toContain('Tools (');
  });

  test('404 goes to stderr with exit 1', async () => {
    const res = await runMcps('show', ['ghost']);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain('MCP server "ghost" not found.');
    expect(res.stdout).toBe('');
  });

  test('a missing name is a usage error', async () => {
    const res = await runMcps('show', []);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain('<name>');
  });
});

describe('podlet mcps start / stop', () => {
  test('start prints the result', async () => {
    const res = await runMcps('start', ['context7']);
    expect(res.code).toBe(0);
    expect(res.stdout).toBe('started context7\n');
  });

  test('a 401 says the server needs authorization and names the auth command', async () => {
    const res = await runMcps('start', ['linear'], {}, {
      startMcp: async () => {
        throw new GatewayError(401, 'Unauthorized', { error: 'Unauthorized', needsAuth: true });
      },
    });
    expect(res.code).toBe(1);
    expect(res.stdout).toBe('');
    expect(res.stderr).toContain('MCP server "linear" requires authorization.');
    expect(res.stderr).toContain('podlet mcps auth linear');
  });

  test('start / stop require a name', async () => {
    expect((await runMcps('start', [])).code).toBe(2);
    expect((await runMcps('stop', [])).code).toBe(2);
  });

  test('stop prints the result and reports "not running" from a 404', async () => {
    const ok = await runMcps('stop', ['context7']);
    expect(ok.code).toBe(0);
    expect(ok.stdout).toBe('stopped context7\n');

    const missing = await runMcps('stop', ['context7'], {}, {
      stopMcp: async () => {
        throw new GatewayError(404, 'MCP not running');
      },
    });
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain('MCP server "context7" is not running.');
  });
});

describe('podlet mcps auth', () => {
  let opened: string[];
  const deps = (client: Partial<McpsClient>, url: string) => ({
    connect: async () => ({ url, client: stubClient(client) }),
    openBrowser: (target: string) => {
      opened.push(target);
    },
  });

  beforeEach(() => {
    opened = [];
  });
  afterEach(() => {
    opened = [];
  });

  test('prints that the server is authorized when the flow finished on the gateway', async () => {
    const res = await capture(() =>
      mcpsCommand('auth', ['billing'], flags(), deps({ authMcp: async () => ({ authorized: true }) }, GATEWAY_URL)),
    );
    expect(res.code).toBe(0);
    expect(res.stdout).toBe('MCP server "billing" is authorized.\n');
    expect(opened).toEqual([]);
  });

  test('opens the browser for a loopback gateway and prints the URL on stdout', async () => {
    const authorizeUrl = 'https://auth.example/authorize?state=abc';
    const res = await capture(() =>
      mcpsCommand('auth', ['linear'], flags(), deps({ authMcp: async () => ({ authorizeUrl }) }, GATEWAY_URL)),
    );
    expect(res.code).toBe(0);
    expect(res.stdout).toBe(`${authorizeUrl}\n`);
    expect(opened).toEqual([authorizeUrl]);
    expect(res.stderr).toContain('Opened the authorization URL in your browser.');
  });

  test('does NOT open a browser for a non-loopback --remote URL', async () => {
    const authorizeUrl = 'https://auth.example/authorize?state=abc';
    const res = await capture(() =>
      mcpsCommand(
        'auth',
        ['linear'],
        flags({ remote: 'https://podlet.example.com' }),
        deps({ authMcp: async () => ({ authorizeUrl }) }, 'https://podlet.example.com'),
      ),
    );
    expect(res.code).toBe(0);
    expect(opened).toEqual([]);
    expect(res.stdout).toBe(`${authorizeUrl}\n`);
    expect(res.stderr).toContain('https://podlet.example.com');
    expect(res.stderr).toContain('callback is served by the gateway');
  });

  test('a 400 (no auth configured) surfaces the gateway message', async () => {
    const res = await capture(() =>
      mcpsCommand(
        'auth',
        ['ctx'],
        flags(),
        deps(
          {
            authMcp: async () => {
              throw new GatewayError(
                400,
                'MCP server "ctx" has no auth configuration. Add an "auth" block to use OAuth.',
              );
            },
          },
          GATEWAY_URL,
        ),
      ),
    );
    expect(res.code).toBe(1);
    expect(res.stderr).toContain('has no auth configuration');
    expect(opened).toEqual([]);
  });

  test('a missing authorization URL is an error', async () => {
    const res = await capture(() =>
      mcpsCommand('auth', ['linear'], flags(), deps({ authMcp: async () => ({}) }, GATEWAY_URL)),
    );
    expect(res.code).toBe(1);
    expect(res.stderr).toContain('did not return an authorization URL');
  });

  test('auth requires a name', async () => {
    const res = await runMcps('auth', []);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain('<name>');
  });
});

describe('podlet mcps remove', () => {
  test('refuses without --yes when nothing can answer a prompt', async () => {
    const res = await runCli(['mcps', 'remove', 'context7']);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain('--yes');
  });

  test('removes with --yes and prints the result', async () => {
    const res = await runMcps('remove', ['context7'], { yes: true });
    expect(res.code).toBe(0);
    expect(res.stdout).toBe('removed context7\n');
  });

  test('passes --cascade through to the gateway', async () => {
    let seenCascade: boolean | undefined;
    const res = await runMcps('remove', ['context7'], { yes: true, cascade: true }, {
      deleteMcp: async (_name, cascade) => {
        seenCascade = cascade;
        return { success: true, detachedFrom: ['coder'] };
      },
    });
    expect(res.code).toBe(0);
    expect(seenCascade).toBe(true);
  });

  test('a 409 lists the referencing agents and mentions --cascade', async () => {
    const res = await runMcps('remove', ['context7'], { yes: true }, {
      deleteMcp: async () => {
        throw new GatewayError(409, 'MCP is used by 2 agent(s)', {
          error: 'MCP is used by 2 agent(s)',
          referencedBy: ['coder', 'researcher'],
        });
      },
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain('MCP is used by 2 agent(s)');
    expect(res.stderr).toContain('coder');
    expect(res.stderr).toContain('researcher');
    expect(res.stderr).toContain('podlet mcps remove context7 --cascade');
  });

  test('remove requires a name', async () => {
    const res = await runMcps('remove', [], { yes: true });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain('<name>');
  });
});

describe('podlet mcps resources', () => {
  const SURFACES = {
    resources: [{ name: 'doc', uri: 'file://doc', description: 'the doc' }],
    resourceTemplates: [],
    prompts: [{ name: 'greet' }],
  };

  test('prints the three surfaces', async () => {
    const res = await runMcps('resources', ['internal'], {}, {
      getMcpResources: async () => SURFACES,
    });
    expect(res.code).toBe(0);
    expect(res.stdout).toContain('MCP server internal');
    expect(res.stdout).toContain('Resources (1):');
    expect(res.stdout).toContain('  doc  file://doc  the doc');
    expect(res.stdout).toContain('Resource templates (0): none');
    expect(res.stdout).toContain('Prompts (1):');
  });

  test('--json prints the three arrays', async () => {
    const res = await runMcps('resources', ['internal'], { json: true }, {
      getMcpResources: async () => SURFACES,
    });
    expect(res.code).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual({
      name: 'internal',
      resources: SURFACES.resources,
      resourceTemplates: [],
      prompts: SURFACES.prompts,
    });
  });

  test('404 "not running" is a clear message with the start hint', async () => {
    const res = await runMcps('resources', ['linear']);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain('is not running');
    expect(res.stderr).toContain('podlet mcps start linear');
  });

  test('404 "not found" is reported as such', async () => {
    const res = await runMcps('resources', ['ghost'], {}, {
      getMcpResources: async () => {
        throw new GatewayError(404, 'MCP not found');
      },
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain('MCP server "ghost" not found.');
  });

  test('resources requires a name', async () => {
    const res = await runMcps('resources', []);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain('<name>');
  });
});
