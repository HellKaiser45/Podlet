export interface FlagSpec {
  type: 'boolean' | 'string';
  alias?: string;
}

export type FlagSpecs = Record<string, FlagSpec>;

export interface ParsedArgs {
  flags: Record<string, string | boolean>;
  positionals: string[];
}

export type ParseResult =
  | { ok: true; value: ParsedArgs }
  | { ok: false; error: string };

/**
 * Small declarative parser: canonical `--name` flags with optional single-char
 * aliases, `--name=value` and `--name value` forms, and `--` to end flags.
 * Unknown options are errors so typos surface as usage exits instead of being
 * silently ignored.
 */
export function parseArgv(argv: string[], specs: FlagSpecs): ParseResult {
  const aliasToName = new Map<string, string>();
  for (const [name, spec] of Object.entries(specs)) {
    if (spec.alias) aliasToName.set(spec.alias, name);
  }

  const flags: Record<string, string | boolean> = {};
  const positionals: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];

    if (token === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }

    if (token.startsWith('--') && token.length > 2) {
      const body = token.slice(2);
      const eq = body.indexOf('=');
      const name = eq >= 0 ? body.slice(0, eq) : body;
      const inlineValue = eq >= 0 ? body.slice(eq + 1) : undefined;
      const spec = specs[name];
      if (!spec) return { ok: false, error: `Unknown option: --${name}` };
      if (spec.type === 'boolean') {
        if (inlineValue !== undefined) return { ok: false, error: `Option --${name} does not take a value` };
        flags[name] = true;
        continue;
      }
      if (inlineValue !== undefined) {
        flags[name] = inlineValue;
        continue;
      }
      const next = argv[i + 1];
      if (next === undefined) return { ok: false, error: `Option --${name} requires a value` };
      flags[name] = next;
      i++;
      continue;
    }

    if (token.startsWith('-') && token.length > 1) {
      const alias = token.slice(1);
      const name = aliasToName.get(alias);
      if (!name) return { ok: false, error: `Unknown option: -${alias}` };
      const spec = specs[name];
      if (spec.type === 'boolean') {
        flags[name] = true;
        continue;
      }
      const next = argv[i + 1];
      if (next === undefined) return { ok: false, error: `Option -${alias} requires a value` };
      flags[name] = next;
      i++;
      continue;
    }

    positionals.push(token);
  }

  return { ok: true, value: { flags, positionals } };
}

export function stringFlag(parsed: ParsedArgs, name: string): string | undefined {
  const value = parsed.flags[name];
  return typeof value === 'string' ? value : undefined;
}

export function boolFlag(parsed: ParsedArgs, name: string): boolean {
  return parsed.flags[name] === true;
}
