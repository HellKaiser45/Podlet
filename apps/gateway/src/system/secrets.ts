import { dirname, join } from 'node:path';
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';

/**
 * Secrets live in `<podletDir>/.env`, the same file the Python service reads
 * with python-dotenv. The gateway never loads this file into its process env and
 * never sends a value back out: it only reports which names are populated and
 * can write a single `NAME='value'` line.
 */

/** Same shape python-dotenv expects for an env var name. */
const NAME_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;

export class SecretsManager {
  private envPath: string;

  constructor(podletDir: string) {
    this.envPath = join(podletDir, '.env');
  }

  /**
   * Reports, per requested name, whether the file already carries a value. Names
   * that could never be written (bad shape) are reported unset rather than
   * throwing, so one hand-edited models.json entry cannot break the listing.
   */
  async list(names: string[]): Promise<Array<{ name: string; set: boolean }>> {
    const unique = Array.from(new Set(names)).sort();
    const raw = await this.readEnv();
    const lines = raw === '' ? [] : raw.split('\n');

    return unique.map((name) => ({
      name,
      set: NAME_PATTERN.test(name) && lines.some((line) => this.hasValue(line, name)),
    }));
  }

  /**
   * Writes exactly one line and leaves the rest of the file untouched, so
   * comments, ordering and a missing trailing newline all survive. The value is
   * single-quoted because single quotes are rejected from the value itself.
   */
  async set(name: string, value: string): Promise<void> {
    if (!NAME_PATTERN.test(name)) {
      throw new Error('Invalid secret name');
    }
    if (typeof value !== 'string' || value === '' || /[\n\r']/.test(value)) {
      throw new Error('Invalid secret value');
    }

    const raw = await this.readEnv();
    const trailingNewline = raw.endsWith('\n');
    const body = raw === '' ? '' : trailingNewline ? raw.slice(0, -1) : raw;
    const lines = body === '' ? [] : body.split('\n');

    const entry = `${name}='${value}'`;
    const linePrefix = new RegExp(`^${name}\\s*=`);
    const index = lines.findIndex((line) => linePrefix.test(line));

    if (index === -1) {
      lines.push(entry);
    } else {
      lines[index] = entry;
    }

    let content = lines.join('\n');
    if (trailingNewline && content !== '') content += '\n';

    await this.writeEnv(content);
  }

  private async readEnv(): Promise<string> {
    try {
      return await readFile(this.envPath, 'utf8');
    } catch {
      // Missing file: every name reads as unset and set() starts from scratch.
      return '';
    }
  }

  /** True when the line assigns a non-empty value (quotes stripped) to `name`. */
  private hasValue(line: string, name: string): boolean {
    const match = new RegExp(`^${name}\\s*=(.*)$`).exec(line);
    if (!match) return false;

    let value = match[1].trim();
    const first = value[0];
    if (
      value.length >= 2 &&
      (first === "'" || first === '"') &&
      value.endsWith(first)
    ) {
      value = value.slice(1, -1);
    }

    return value !== '';
  }

  /**
   * Temp file + rename in the same directory so a crash mid-write can never
   * leave a truncated .env behind. An existing file keeps its mode; a new one
   * is created 0600.
   */
  private async writeEnv(content: string): Promise<void> {
    const dir = dirname(this.envPath);
    await mkdir(dir, { recursive: true });

    let mode = 0o600;
    try {
      mode = (await stat(this.envPath)).mode & 0o777;
    } catch {
      mode = 0o600;
    }

    const tmp = join(dir, `.env.${process.pid}.${Date.now().toString(36)}.tmp`);
    try {
      await writeFile(tmp, content, { encoding: 'utf8', mode });
      // umask can strip bits from the creation mode; set it explicitly.
      await chmod(tmp, mode);
      await rename(tmp, this.envPath);
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => { });
      throw err;
    }
  }
}

export default SecretsManager;