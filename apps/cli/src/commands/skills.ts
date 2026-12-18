import {
  installDiscoveredSkill,
  listInstalledSkills,
  matchSkillGlob,
  resolveSkillSource,
  type DiscoveredSkill,
  type InstallResult,
} from '../skills.ts';
import { EXIT_GENERAL_ERROR, EXIT_OK, EXIT_USAGE } from '../exit.ts';

function stdout(text: string): void {
  process.stdout.write(text);
}
function stderr(text: string): void {
  process.stderr.write(`${text}\n`);
}

export interface SkillsFlags {
  json: boolean;
  skill?: string;
  list: boolean;
  force: boolean;
}

function printCandidates(candidates: DiscoveredSkill[]): void {
  for (const candidate of candidates) {
    stderr(`  ${candidate.name}  ${candidate.filePath}`);
  }
}

export async function skillsCommand(
  sub: string,
  positionals: string[],
  flags: SkillsFlags,
): Promise<number> {
  if (sub === 'list') {
    const skills = await listInstalledSkills();
    if (flags.json) {
      stdout(
        JSON.stringify(
          skills.map(({ name, description, path, valid }) => ({ name, description, path, valid })),
          null,
          2,
        ) + '\n',
      );
    } else {
      for (const skill of skills) {
        stdout(skill.description ? `${skill.name} — ${skill.description}\n` : `${skill.name}\n`);
      }
    }
    return EXIT_OK;
  }

  if (sub === 'add') {
    const source = positionals[0];
    if (!source) {
      stderr('Usage error: skills add requires a <source> (local dir/file, owner/repo, or GitHub URL)');
      return EXIT_USAGE;
    }

    let resolved;
    try {
      resolved = await resolveSkillSource(source);
    } catch (err) {
      stderr(err instanceof Error ? err.message : String(err));
      return EXIT_GENERAL_ERROR;
    }

    try {
      const candidates = resolved.skills;
      if (candidates.length === 0) {
        stderr(`No SKILL.md found in ${source}`);
        return EXIT_GENERAL_ERROR;
      }

      if (flags.list) {
        if (flags.json) {
          stdout(
            JSON.stringify(
              candidates.map((c) => ({
                name: c.name,
                description: c.description,
                path: c.filePath,
                valid: c.frontmatter.ok,
              })),
              null,
              2,
            ) + '\n',
          );
        } else {
          for (const c of candidates) {
            stdout(c.description ? `${c.name} — ${c.description}\n` : `${c.name}\n`);
          }
        }
        return EXIT_OK;
      }

      let selected: DiscoveredSkill[];
      if (flags.skill) {
        selected = candidates.filter((c) => matchSkillGlob(flags.skill!, c.name));
        if (selected.length === 0) {
          stderr(`No skill matching "${flags.skill}" in ${source}. Candidates:`);
          printCandidates(candidates);
          return EXIT_USAGE;
        }
      } else if (candidates.length > 1) {
        stderr(`Multiple skills found in ${source}; pass --skill <name> (or --list to inspect). Candidates:`);
        printCandidates(candidates);
        return EXIT_USAGE;
      } else {
        selected = candidates;
      }

      const installed: InstallResult[] = [];
      for (const skill of selected) {
        const outcome = await installDiscoveredSkill(skill, { force: flags.force });
        if (!outcome.ok) {
          stderr(outcome.error);
          return EXIT_GENERAL_ERROR;
        }
        installed.push(outcome.result);
      }

      if (flags.json) {
        stdout(JSON.stringify({ installed, skipped: [] }, null, 2) + '\n');
      } else {
        for (const item of installed) {
          stdout(`installed ${item.name} -> ${item.path}\n`);
        }
      }
      return EXIT_OK;
    } finally {
      await resolved.cleanup();
    }
  }

  stderr(`Usage error: unknown skills subcommand: ${sub}`);
  return EXIT_USAGE;
}
