export interface FlagSpec {
  type: 'boolean' | 'string';
  alias?: string;
  /**
   * A repeatable string flag keeps every occurrence, in order, instead of the
   * last one winning (`--header A=1 --header B=2`).
   */
  repeatable?: boolean;
}

export type FlagSpecs = Record<string, FlagSpec>;

export type FlagValue = string | boolean | string[];

export interface ParsedArgs {
  flags: Record<string, FlagValue>;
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

  const flags: Record<string, FlagValue> = {};
  const positionals: string[] = [];

  const setString = (spec: FlagSpec, name: string, value: string): void => {
    if (!spec.repeatable) {
      flags[name] = value;
      return;
    }
    const existing = flags[name];
    if (Array.isArray(existing)) existing.push(value);
    else flags[name] = [value];
  };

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
        setString(spec, name, inlineValue);
        continue;
      }
      const next = argv[i + 1];
      if (next === undefined) return { ok: false, error: `Option --${name} requires a value` };
      setString(spec, name, next);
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
      setString(spec, name, next);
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

/** Every occurrence of a repeatable string flag, or an empty array. */
export function listFlag(parsed: ParsedArgs, name: string): string[] {
  const value = parsed.flags[name];
  if (Array.isArray(value)) return value;
  return typeof value === 'string' ? [value] : [];
}
