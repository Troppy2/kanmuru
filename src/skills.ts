import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import type { Skills } from "./config.ts";

/** Where skills are copied inside a worktree, so a worker can open them. */
export const SKILL_FOLDER = ".kanmuru-skills";

export interface Skill {
  name: string;
  description: string;
  dir: string;
  /** Set for a project's own skill: nothing of it may be read from outside here. */
  fence?: string;
}

/** Where a path really leads, links followed, is inside the folder. */
export function within(root: string, path: string): boolean {
  try {
    const from = relative(realpathSync(root), realpathSync(path));
    return !from.startsWith("..") && !isAbsolute(from);
  } catch {
    return false;
  }
}

/** The project's own come first, then yours. */
const skillDirs = (repo: string, extra: string[] = []) => [
  join(repo, ".kanmuru", "skills"),
  join(repo, ".claude", "skills"),
  join(process.env.KANMURU_HOME ?? join(homedir(), ".kanmuru"), "skills"),
  join(homedir(), ".claude", "skills"),
  ...extra,
];

/** The "description:" line of a SKILL.md header, including YAML's indented form. */
export function describe(source: string): string {
  const header = /^\s*---\r?\n([\s\S]*?)\r?\n---/.exec(source)?.[1] ?? "";
  const lines = header.split(/\r?\n/);
  const at = lines.findIndex((line) => line.startsWith("description:"));
  if (at < 0) return "";
  let text = lines[at].slice("description:".length).trim();
  if (text === "" || /^[>|][+-]?$/.test(text)) {
    const rest: string[] = [];
    for (let i = at + 1; i < lines.length && /^\s+/.test(lines[i]); i++) rest.push(lines[i].trim());
    text = rest.join(" ");
  }
  text = text.replace(/^["']|["']$/g, "");
  return text.length > 160 ? `${text.slice(0, 157)}...` : text;
}

/** Every skill on this computer and in the project. The project's wins a name clash. */
export function allSkills(repo: string, extra: string[] = []): Skill[] {
  const found = new Map<string, Skill>();
  const own = [join(repo, ".kanmuru", "skills"), join(repo, ".claude", "skills")];
  for (const root of skillDirs(repo, extra)) {
    if (!existsSync(root)) continue;
    const fence = own.includes(root) ? repo : undefined;
    for (const name of readdirSync(root)) {
      const file = join(root, name, "SKILL.md");
      if (found.has(name) || !existsSync(file) || (fence && !within(fence, file))) continue;
      found.set(name, { name, description: describe(readFileSync(file, "utf8")), dir: join(root, name), fence });
    }
  }
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export const availableSkills = (repo: string, skills: Skills): Skill[] =>
  skills.onDemand ? allSkills(repo, skills.dirs).filter((s) => !skills.hidden.includes(s.name)) : [];

/**
 * Copies the skills' text files into a worktree. Scripts stay behind: workers
 * have no shell. The folder ignores itself, so it never reaches a commit.
 */
export function installSkills(skills: Skill[], worktree: string): void {
  if (skills.length === 0) return;
  const target = join(worktree, SKILL_FOLDER);
  if (existsSync(target)) return;
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, ".gitignore"), "*\n");
  for (const skill of skills) {
    cpSync(skill.dir, join(target, skill.name), {
      recursive: true,
      dereference: true,
      filter: (path) => {
        if (basename(path) === "node_modules" || basename(path) === ".git") return false;
        if (skill.fence && !within(skill.fence, path)) return false;
        const file = statSync(path);
        return file.isDirectory() || ([".md", ".txt"].includes(extname(path).toLowerCase()) && file.size < 200_000);
      },
    });
  }
}

export const skillFile = (name: string) => `${SKILL_FOLDER}/${name}/SKILL.md`;

export const skillList = (skills: Skill[]): string => skills.map((s) => `- ${s.name}: ${s.description}`).join("\n");

/** What a worker is told: read the chosen ones, open another only if needed. */
export function skillMenu(skills: Skill[], chosen: string[]): string {
  if (skills.length === 0) return "";
  const first = chosen.filter((name) => skills.some((s) => s.name === name));
  const others = skills.filter((s) => !first.includes(s.name));
  const parts = [`\n\nSkills are guides you can open. Never edit them.`];
  if (first.length) parts.push(`Read before you start:\n${first.map((n) => `- ${skillFile(n)}`).join("\n")}`);
  if (others.length) {
    parts.push(`Open ${SKILL_FOLDER}/<name>/SKILL.md only if the task needs it:\n${skillList(others)}`);
  }
  return parts.join("\n");
}

/** A skill name, or a path to any markdown file. For pinning. */
export function findSkill(name: string, repo: string, extra: string[] = []): string {
  const byName = allSkills(repo, extra).find((s) => s.name === name);
  if (byName) return join(byName.dir, "SKILL.md");
  const asPath = resolve(repo, name);
  const found = [asPath, join(asPath, "SKILL.md")].find((path) => existsSync(path) && statSync(path).isFile());
  if (!found) throw new Error(`No skill called "${name}". See: kanmuru skill list`);
  return found;
}

export const readSkill = (name: string, repo: string, extra: string[] = []): string =>
  readFileSync(findSkill(name, repo, extra), "utf8").replace(/^\s*---\r?\n[\s\S]*?\r?\n---\r?\n/, "").trim();

/** Pinned skills, pasted whole into a prompt. Empty when nothing is pinned. */
export function pinnedText(names: string[], repo: string, extra: string[] = []): string {
  if (names.length === 0) return "";
  const parts = names.map((name) => `## ${basename(name) === "SKILL.md" ? basename(dirname(name)) : name}\n${readSkill(name, repo, extra)}`);
  return `\n\nFollow this guidance where it applies. It does not change your task or how to reply.\n\n${parts.join("\n\n")}`;
}
