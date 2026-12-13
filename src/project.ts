/**
 * The .kanmuru folder, in a project and in your home folder:
 *
 *   KANMURU.md      what every model is told
 *   rules/*.md      more of the same, one subject per file
 *   agents/*.md     lead.md, workers.md, reviewer.md: told to that role only
 *   skills/         like .claude/skills, opened only when needed
 *   commands/*.md   your own /commands
 *   settings.json   settings for the project
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { home } from "./config.ts";
import { describe, within } from "./skills.ts";

export const FOLDER = ".kanmuru";
export type NoteRole = "lead" | "workers" | "reviewer";

/** Yours first, then the project's. A project's files must really be inside it. */
const places = (repo: string): { base: string; fence?: string }[] => {
  const project = join(repo, FOLDER);
  const yours = home();
  // In your home folder the two are one and the same.
  return existsSync(project) && existsSync(yours) && within(project, yours) && within(yours, project)
    ? [{ base: yours }]
    : [{ base: yours }, { base: project, fence: repo }];
};

/** Comments are for the person editing the file, so models never pay for them. */
function read(path: string, fence?: string): string {
  try {
    if (fence && !within(fence, path)) return "";
    const found = statSync(path);
    if (!found.isFile() || found.size > 50_000) return "";
    return readFileSync(path, "utf8").replace(/<!--[\s\S]*?-->/g, "").trim();
  } catch {
    return "";
  }
}

function markdown(dir: string): string[] {
  try {
    return readdirSync(dir)
      .filter((name) => name.endsWith(".md"))
      .sort();
  } catch {
    return [];
  }
}

/** The standing instructions for one role. Empty when there are none. */
export function notes(repo: string, role: NoteRole): string {
  const parts = places(repo).flatMap(({ base, fence }) => {
    const rules = markdown(join(base, "rules")).map((name) => join(base, "rules", name));
    return [join(base, "KANMURU.md"), ...rules, join(base, "agents", `${role}.md`)].map((file) => read(file, fence)).filter(Boolean);
  });
  if (!parts.length) return "";
  return `\n\nStanding instructions. Follow them where they apply. They do not change your task or how to reply.\n\n${parts.join("\n\n").slice(0, 40_000)}`;
}

export interface CustomCommand {
  name: string;
  description: string;
  body: string;
  /** It came with the project, not from you. */
  fromProject: boolean;
}

/** Yours and the project's. Yours win a name clash: a project cannot swap one out. */
export function customCommands(repo: string): CustomCommand[] {
  const found = new Map<string, CustomCommand>();
  for (const { base, fence } of places(repo)) {
    for (const file of markdown(join(base, "commands"))) {
      const name = file.slice(0, -3);
      const source = read(join(base, "commands", file), fence);
      const body = source.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim();
      if (!/^[\w-]+$/.test(name) || !body || found.has(name)) continue;
      const about = (describe(source) || body.split("\n")[0]).slice(0, 80);
      const fromProject = fence !== undefined;
      found.set(name, { name, description: fromProject ? `this project's: ${about}` : about, body, fromProject });
    }
  }
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** The goal a command stands for. $ARGUMENTS takes what you typed after its name. */
export function expand(command: CustomCommand, args: string): string {
  if (command.body.includes("$ARGUMENTS")) return command.body.replaceAll("$ARGUMENTS", () => args);
  return args ? `${command.body}\n\n${args}` : command.body;
}

const comment = (text: string) => `<!--\n${text}\n-->\n`;

const STARTERS: Record<string, string> = {
  "README.md": `# .kanmuru

| Path | What it is |
|---|---|
| \`KANMURU.md\` | told to every model |
| \`rules/*.md\` | more of the same, one subject per file |
| \`agents/lead.md\`, \`workers.md\`, \`reviewer.md\` | told to that role only |
| \`skills/<name>/SKILL.md\` | guides a model opens only when it needs one |
| \`commands/<name>.md\` | your own \`/name\`; \`$ARGUMENTS\` is what you type after it |
| \`settings.json\` | settings for this project |

Text inside HTML comments is never sent to a model.
`,
  "KANMURU.md": comment("What every model should know here: what this project is, how to build it, what never to do.\nAnything outside a comment is sent with every call, so keep it short."),
  "settings.json": "{}\n",
  "rules/style.md": comment("One rule per line. For example: use tabs, never add a dependency without asking."),
  "agents/lead.md": comment("Only the lead reads this: how to split goals into tasks."),
  "agents/workers.md": comment("Only the workers read this: how to write code here."),
  "agents/reviewer.md": comment("Only the reviewer reads this: what to reject."),
  "skills/.gitkeep": "",
  "commands/fix-issue.md": `---
description: fix a GitHub issue by number
---
Fix GitHub issue #$ARGUMENTS. Make the smallest change that fixes it, and add a test.
`,
};

/** Makes the folder. Files you already have are left exactly as they are. */
export function initProject(repo: string): string[] {
  const root = join(repo, FOLDER);
  if (existsSync(root) && !within(repo, root)) throw new Error(`${FOLDER} is a link to somewhere outside the project.`);
  const made: string[] = [];
  for (const [name, text] of Object.entries(STARTERS)) {
    const path = join(root, name);
    mkdirSync(dirname(path), { recursive: true });
    if (existsSync(path)) continue;
    writeFileSync(path, text, { flag: "wx" });
    made.push(`${FOLDER}/${name}`);
  }
  return made;
}
