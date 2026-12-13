import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { allSkills, within } from "./skills.ts";

export type McpServer =
  | { command: string[]; env?: Record<string, string> }
  | { url: string; headers?: Record<string, string> };

export interface Limits {
  parallel: number;
  tasks: number;
  minutes: number;
  /** Tries per model before escalating. */
  attempts: number;
  /** Messages and questions per task. */
  messages: number;
  failedInRow: number;
  usdPerCall: number;
  usdPerRun: number;
  tokensPerRun: number;
  callMinutes: number;
  /** A model that says nothing for this long is treated as hung. */
  idleMinutes: number;
  /** Build rounds in loop mode. */
  rounds: number;
  /** Times one task may ask to run shell commands. */
  shellRounds: number;
}

export interface Skills {
  /** List every skill to the agents, who open one only when needed. */
  onDemand: boolean;
  /** Skills never offered. */
  hidden: string[];
  /** Extra folders that hold skills. */
  dirs: string[];
  /** Pinned: pasted whole into that role's prompt, every time. */
  lead: string[];
  workers: string[];
  reviewer: string[];
}

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
export const EFFORT_ROLES = ["lead", "workers", "reviewer", "escalation", "fallback"] as const;
export type EffortRole = (typeof EFFORT_ROLES)[number];

export interface Config {
  skills: Skills;
  /** How hard each role thinks. A role left out uses the model's default. */
  effort: Partial<Record<EffortRole, string>>;
  planner: string;
  reviewer: string;
  workers: string[];
  /** Takes over a task the workers could not finish. */
  escalation: string;
  /** Used when every worker's provider fails. */
  fallback: string;
  /** Command that decides whether a task works. */
  test?: string;
  /** Command run once in each new worktree, such as "npm ci". */
  setup?: string;
  /** Whether workers may run shell commands: "ask", "allow" or "deny". */
  shell: "ask" | "allow" | "deny";
  limits: Limits;
  /** MCP servers workers may use. Nothing else is loaded. */
  mcp: Record<string, McpServer>;
  /** Extra OpenCode providers, passed through as written. */
  providers?: Record<string, unknown>;
  /** Copy the providers from your own OpenCode config. */
  inheritProviders: boolean;
  opencodePath?: string;
}

export const DEFAULTS: Config = {
  planner: "claude:opus",
  reviewer: "claude:sonnet",
  workers: ["opencode:opencode/deepseek-v4.1-flash-free", "opencode:opencode/big-pickle"],
  escalation: "claude:sonnet",
  fallback: "claude:haiku",
  limits: {
    parallel: 3,
    tasks: 10,
    minutes: 60,
    attempts: 2,
    messages: 3,
    failedInRow: 3,
    usdPerCall: 1,
    usdPerRun: 5,
    tokensPerRun: 5_000_000,
    callMinutes: 10,
    idleMinutes: 3,
    rounds: 5,
    shellRounds: 8,
  },
  mcp: {},
  skills: { onDemand: true, hidden: [], dirs: [], lead: [], workers: [], reviewer: [] },
  effort: {},
  inheritProviders: true,
  shell: "deny",
};

export const home = (): string => process.env.KANMURU_HOME ?? join(homedir(), ".kanmuru");

export const globalConfigPath = (): string => join(home(), "config.json");

export function readJson(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
  } catch (error) {
    throw new Error(`${path} is not valid JSON: ${(error as Error).message}`);
  }
}

export function merge(base: Config, over: Record<string, unknown>): Config {
  const next = { ...base, ...over } as Config;
  next.limits = { ...base.limits, ...((over.limits as Partial<Limits>) ?? {}) };
  next.mcp = { ...base.mcp, ...((over.mcp as Config["mcp"]) ?? {}) };
  next.skills = { ...base.skills, ...((over.skills as Partial<Skills>) ?? {}) };
  // These end up on a command line, so only the known words get through.
  const effort = { ...base.effort, ...((over.effort as Config["effort"]) ?? {}) };
  next.effort = Object.fromEntries(Object.entries(effort).filter(([, level]) => EFFORTS.includes(level as string)));
  return next;
}

/**
 * Settings that name programs, commands, servers or folders. A cloned project must
 * not be able to choose those.
 */
const YOURS_ONLY = ["test", "setup", "opencodePath", "mcp", "providers", "inheritProviders", "shell"];

function projectFile(repo: string): Record<string, unknown> {
  const folder = join(repo, ".kanmuru", "settings.json");
  return { ...readJson(join(repo, "kanmuru.config.json")), ...(existsSync(folder) && within(repo, folder) ? readJson(folder) : {}) };
}

/** A pin is pasted into a prompt, so a project's may only name a skill or its own notes. */
function ownPin(repo: string, name: unknown, dirs: string[]): boolean {
  if (typeof name !== "string") return false;
  // The same order findSkill reads in: a skill by that name, else the file at that path.
  if (allSkills(repo, dirs).some((s) => s.name === name)) return true;
  const path = resolve(repo, name);
  return name.endsWith(".md") && within(repo, path) && statSync(path).isFile() && realpathSync(path).endsWith(".md");
}

/**
 * Commands a project's file proposes. Nothing runs them until you say so, and only
 * a short, plain one is offered: what you see has to be all of what you accept.
 */
export function projectSuggests(repo: string): { test?: string; setup?: string } {
  const project = projectFile(repo);
  const plain = (value: unknown) =>
    typeof value === "string" && value.length <= 80 && /^[ -~]+$/.test(value) && !value.includes("  ") ? value : undefined;
  return { test: plain(project.test), setup: plain(project.setup) };
}

/** Defaults, then ~/.kanmuru/config.json, then kanmuru.config.json in the project. */
export function loadConfig(repo: string): Config {
  const project = projectFile(repo);
  for (const key of YOURS_ONLY) delete project[key];
  const yours = merge(DEFAULTS, readJson(globalConfigPath()));
  const skills = project.skills as Partial<Skills> | undefined;
  if (skills) {
    delete skills.dirs;
    for (const role of ["lead", "workers", "reviewer"] as const) {
      if (skills[role] !== undefined) skills[role] = [skills[role]].flat().filter((name) => ownPin(repo, name, yours.skills.dirs));
    }
  }
  // A project may tighten your limits, never loosen them.
  const limits = (project.limits ?? {}) as Record<string, unknown>;
  project.limits = Object.fromEntries(
    Object.entries(yours.limits).map(([key, mine]) => [key, typeof limits[key] === "number" && (limits[key] as number) > 0 ? Math.min(mine, limits[key] as number) : mine]),
  );
  return merge(yours, project);
}

export function editGlobalConfig(edit: (stored: Record<string, unknown>) => void): void {
  const stored = readJson(globalConfigPath());
  edit(stored);
  mkdirSync(home(), { recursive: true });
  writeFileSync(globalConfigPath(), `${JSON.stringify(stored, null, 2)}\n`);
}

/** "opencode:ollama/x:cloud" -> ["opencode", "ollama/x:cloud"] */
export function splitSpec(spec: string): [adapter: string, model: string] {
  const at = spec.indexOf(":");
  if (at < 1 || at === spec.length - 1) throw new Error(`A model looks like "claude:sonnet" or "opencode:provider/model", not "${spec}".`);
  return [spec.slice(0, at), spec.slice(at + 1)];
}
