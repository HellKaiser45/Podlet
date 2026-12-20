import { mkdir, readdir, rm, stat } from "node:fs/promises";
import type { SkillDetail, SkillFrontmatter, SkillInfo, Skillneeded } from "../types.js";
import { YAML } from "bun";
import { dirname, join, resolve, sep } from 'node:path'
import { VirtualFileSystem } from "./sandbox.js"
import { SerialQueue } from "../utils/serial-queue.js"

const SKILL_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/

export default class SkillsManager {
  private filepath: string;
  availableSkills: Record<string, Skillneeded> = {};
  private serialQueue = new SerialQueue();

  constructor(path: string) {
    this.filepath = join(path, 'skills');
  }

  async loadSkill(path: string, separator: string = "---") {
    const fullPath = join(this.filepath, path)
    let filecontent: string
    try {
      filecontent = await Bun.file(fullPath).text()
    } catch (err) {
      console.warn(`[loadSkill] Failed to read ${path}: ${err}`)
      return
    }
    const start = filecontent.indexOf(separator)
    const end = filecontent.indexOf(separator, start + separator.length)
    const rawYaml = filecontent.slice(start + separator.length, end)

    let frontmatter: SkillFrontmatter
    try {
      frontmatter = YAML.parse(rawYaml) as SkillFrontmatter
    } catch (firstErr) {
      try {
        const patched = rawYaml.split('\n').map((line: string) => {
          const m = line.match(/^(\s*\w[\w-]*\s*:\s*)(.+)$/s)
          if (!m) return line
          const [, prefix, value] = m
          const trimmed = value.trim()
          if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) return line
          if (/https?:\/\//.test(trimmed) || /^\d{4}-\d{2}-\d{2}/.test(trimmed)) return line
          if (!trimmed.includes(':')) return line
          return `${prefix}"${trimmed}"`
        }).join('\n')
        frontmatter = YAML.parse(patched) as SkillFrontmatter
      } catch (secondErr) {
        console.warn(`[loadSkill] Malformed YAML in ${path}, skipping: ${secondErr}`)
        return
      }
    }

    if (!frontmatter.name) {
      console.warn(`[loadSkill] Missing "name" in ${path}, skipping.`)
      return
    }
    if (!frontmatter.description) {
      console.warn(`[loadSkill] Missing "description" in ${path}, skipping.`)
      return
    }

    this.availableSkills[frontmatter.name] = {
      name: frontmatter.name,
      description: frontmatter.description,
      location: join(this.filepath, dirname(path)),
      dir: dirname(path).split(sep).join('/'),
    }
  }

  async LoadSkillsDefs() {
    this.availableSkills = {}
    const files = await readdir(this.filepath, { recursive: true });
    const skillsfm: Promise<void>[] = []
    for (const file of files) {
      if (file.includes("SKILL.md")) {
        skillsfm.push(this.loadSkill(file))
      }
    }
    const results = await Promise.allSettled(skillsfm)
    for (const r of results) {
      if (r.status === "rejected") {
        console.warn(`[LoadSkillsDefs] A skill failed to load: ${r.reason}`)
      }
    }
  }

  //---------------------------------------------------------------------
  // CRUD
  //---------------------------------------------------------------------

  async list(): Promise<SkillInfo[]> {
    return Object.values(this.availableSkills)
      .map((skill) => ({ name: skill.name, description: skill.description }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  }

  async read(name: string): Promise<SkillDetail> {
    const dir = this.resolveDir(name)
    await this.ensureExists(name, dir)
    const raw = await Bun.file(join(dir, "SKILL.md")).text()
    const { description, body } = this.parse(raw)
    const files = await this.listFiles(name)
    return { name, description: description ?? "", body, files }
  }

  async listFiles(name: string): Promise<string[]> {
    const dir = this.resolveDir(name)
    await this.ensureExists(name, dir)
    const entries = (await readdir(dir, { recursive: true })) as string[]
    const files: string[] = []
    for (const entry of entries) {
      const info = await stat(join(dir, entry)).catch(() => null)
      if (!info?.isFile()) continue
      files.push(entry.split(sep).join("/"))
    }
    return files.sort()
  }

  async create(name: string, description: string, body: string): Promise<SkillDetail> {
    return this.serialQueue.enqueue(async () => {
      const dir = this.resolveDir(name)
      const existing = await stat(dir).catch(() => null)
      if (existing) {
        throw new Error("Skill already exists: " + name)
      }
      await mkdir(dir, { recursive: true })
      await Bun.write(join(dir, "SKILL.md"), this.format(name, description, body))
      await this.LoadSkillsDefs()
      return this.read(name)
    })
  }

  async update(name: string, patch: { description?: string; body?: string }): Promise<SkillDetail> {
    return this.serialQueue.enqueue(async () => {
      const dir = this.resolveDir(name)
      await this.ensureExists(name, dir)
      const filePath = join(dir, "SKILL.md")
      const current = await Bun.file(filePath).text()
      const parsed = this.parse(current)
      const description = patch.description !== undefined ? patch.description : (parsed.description ?? "")
      const body = patch.body !== undefined ? patch.body : parsed.body
      await Bun.write(filePath, this.format(name, description, body))
      await this.LoadSkillsDefs()
      return this.read(name)
    })
  }

  async delete(name: string): Promise<void> {
    return this.serialQueue.enqueue(async () => {
      const dir = this.resolveDir(name)
      await this.ensureExists(name, dir)
      await rm(dir, { recursive: true, force: true })
      this.availableSkills = {}
      await this.LoadSkillsDefs()
    })
  }

  //---------------------------------------------------------------------
  // Internals
  //---------------------------------------------------------------------

  private resolveDir(name: string): string {
    // Callers use the frontmatter name; the directory it lives in is an internal detail.
    const base = resolve(this.filepath)
    const known = this.availableSkills[name]?.dir
    const rel = known ?? name
    // Only new (not yet loaded) names need to be valid slugs; a loaded skill's
    // directory comes from our own scan and is trusted, but still confined.
    if (known === undefined && !SKILL_NAME_PATTERN.test(rel)) {
      throw new Error("Invalid skill name: " + name)
    }
    const dir = resolve(join(this.filepath, rel))
    if (!dir.startsWith(base + sep)) {
      throw new Error("Invalid skill name: " + name)
    }
    return dir
  }

  private async ensureExists(name: string, dir: string): Promise<void> {
    const info = await stat(dir).catch(() => null)
    if (!info?.isDirectory()) {
      throw new Error("Skill not found: " + name)
    }
  }

  private parse(content: string): { description: string | undefined; body: string } {
    const separator = "---"
    const start = content.indexOf(separator)
    if (start === -1) return { description: undefined, body: content.trim() }
    const end = content.indexOf(separator, start + separator.length)
    if (end === -1) return { description: undefined, body: content.trim() }

    const rawYaml = content.slice(start + separator.length, end)
    let description: string | undefined
    try {
      const frontmatter = YAML.parse(rawYaml) as Partial<SkillFrontmatter> | null
      description = frontmatter?.description ?? undefined
    } catch {
      description = undefined
    }

    const body = content.slice(end + separator.length).replace(/^(?:\r?\n)+/, "")
    return { description, body }
  }

  private format(name: string, description: string, body: string): string {
    // JSON.stringify emits a double-quoted YAML scalar, so descriptions holding
    // ": " or "#" survive the parse round-trip.
    return `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\n${body}`
  }

  async injectSkills(skillname: string[], systemprompt: string, vfs: VirtualFileSystem): Promise<string> {
    void vfs
    const validEntries: { skill: Skillneeded; skillDirVpath: string; skillEntryVpath: string }[] = []
    const missing: string[] = []
    for (const name of skillname) {
      if (!this.availableSkills[name]) {
        console.warn(`[injectSkills] Assigned skill "${name}" is not installed under that name — skipping. Installed: ${Object.keys(this.availableSkills).sort().join(', ')}`)
        missing.push(name)
        continue
      }
      const skill = this.availableSkills[name]
      // Skill paths are keyed by the frontmatter name: the directory the
      // SKILL.md lives in is an internal storage detail the model never sees.
      const skillDirVpath = `skills/${skill.name}`
      const skillEntryVpath = `${skillDirVpath}/SKILL.md`
      validEntries.push({ skill, skillDirVpath, skillEntryVpath })
    }
    let skillsxml = `MANDATORY SKILL USAGE PROTOCOL

You have access to specialized skills listed below. These are expert instruction sets for specific tasks that you do NOT have in your training data.

RULES:
1. Before starting any task, review the available skills below
2. If a task EVEN PARTIALLY matches a skill description, you MUST read the SKILL.md at its <location> using your read_file tool BEFORE taking any action
3. Call read_file({ paths: ["<location_value>"] }) to load the skill instructions
4. Follow those instructions precisely - they contain procedures, scripts, templates, and reference material you need

EXAMPLES:

User asks: "Create a PowerPoint presentation"
Skill match: pptx-generator with <location>skills/pptx/SKILL.md</location>
Your FIRST action: read_file({ paths: ["skills/pptx/SKILL.md"] })
Then follow the instructions returned.

User asks: "Review my code for security issues"
Skill match: code-reviewer with <location>skills/code-reviewer/SKILL.md</location>
Your FIRST action: read_file({ paths: ["skills/code-reviewer/SKILL.md"] })
Then follow the instructions returned.

NEVER skip reading a relevant skill. The cost of reading an irrelevant skill is minimal. The cost of skipping a relevant one is a degraded result. NO EXCEPTIONS.

When a skill references relative paths (scripts/, references/, templates/), resolve them against the skill's <directory>.

<available_skills>
`
    for (const entry of validEntries) {
      skillsxml += `
<skill>
<name>${entry.skill.name}</name>
<description>${entry.skill.description}</description>
<location>${entry.skillEntryVpath}</location>
<directory>${entry.skillDirVpath}</directory>
</skill>
`
    }
    skillsxml += `</available_skills>`

    const blocks: string[] = [systemprompt]
    if (validEntries.length > 0) blocks.push(skillsxml)
    if (missing.length > 0) {
      const installedList = Object.keys(this.availableSkills).sort().join(', ') || "(none)"
      blocks.push(`<skills_status>
Assigned but NOT installed (access to these paths is denied — do not retry them): ${missing.join(", ")}
Installed skills available on this instance: ${installedList}
Do not retry read_file on a denied skill path. Report the missing skill name to the user instead of substituting your own procedure.
</skills_status>`)
    }
    return blocks.join('\n\n')
  }
}
