import { chmodSync, readdirSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { allSkills, within } from "./skills.ts";

export type McpServer =
  | { command: string[]; env?: Record<string, string> }
  | { url: string; headers?: Record<string, string>; token?: string };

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
  /** A command still running after this long moves to the background. */
  backgroundSeconds: number;
  /** A change this small (lines added or removed) that passes the tests skips the review. 0 always reviews. */
  skipReviewLines: number;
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
  /** Whether workers may run shell commands: "deny", "ask", "allow" or "dangerous". */
  shell: "ask" | "allow" | "deny" | "dangerous";
  limits: Limits;
  /** MCP servers workers may use. Nothing else is loaded. */
  mcp: Record<string, McpServer>;
  /** Extra OpenCode providers, passed through as written. */
  providers?: Record<string, unknown>;
  /** Copy the providers from your own OpenCode config. */
  inheritProviders: boolean;
  opencodePath?: string;
  /** The mode a session starts in. */
  mode?: string;
  /** Run every tool without asking. Secrets stay closed and pushing is still asked. Yours only. */
  bypass?: boolean;
  antigravityPath?: string;
  geminiPath?: string;
  groqPath?: string;
  openrouterPath?: string;
  /** When true, only free-model providers may be used; non-free models fall back to freeFallback. */
  freeOnly?: boolean;
  /** Providers treated as free (matched against the model string after the adapter prefix). */
  freeProviders?: string[];
  /** Free model to fall back to when a non-free model is configured and freeOnly is on. */
  freeFallback?: string;
}

export const DEFAULTS: Config = {
  planner: "claude:opus",
  reviewer: "claude:sonnet",
  workers: ["opencode:opencode/deepseek-v4.1-flash-free", "opencode:opencode/big-pickle"],
  escalation: "claude:sonnet",
  fallback: "claude:haiku",
  limits: {
    parallel: 3,
    tasks: 4,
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
    backgroundSeconds: 20,
    skipReviewLines: 40,
  },
  mcp: {},
  skills: { onDemand: true, hidden: [], dirs: [], lead: [], workers: [], reviewer: [] },
  effort: {},
  inheritProviders: true,
  // Every command is asked about (src/permit.ts); "deny" turns commands off entirely.
  shell: "ask",
  freeOnly: false,
  freeProviders: ["openrouter", "groq", "ollama", "gemini", "mistral", "cerebras"],
  freeFallback: "opencode:openrouter/google/gemma-4-31b-it:free",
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
const YOURS_ONLY = ["bypass", "mode", "test", "setup", "opencodePath", "antigravityPath", "geminiPath", "groqPath", "openrouterPath", "mcp", "providers", "inheritProviders", "shell", "freeOnly", "freeProviders", "freeFallback"];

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
  const config = merge(yours, project);
  validateConfig(config);
  return resolveFreeModels(config);
}

/** A model that passed a real run here, from ~/.kanmuru/models.json. */
export interface Tested {
  model: string;
  /** How long the test edit took. */
  seconds: number;
  /** It also returned a plan the runner could read. */
  lead: boolean;
}

/** With none listed, any model may be picked. */
export const testedModels = (): Tested[] => (readJson(join(home(), "models.json")).models ?? []) as Tested[];

/** Your own sets of models, one file each. A project cannot bring any. */
export function profiles(): Record<string, Record<string, unknown>> {
  const dir = join(home(), "profiles");
  if (!existsSync(dir)) return {};
  return Object.fromEntries(
    readdirSync(dir)
      .filter((file) => /^[\w-]+\.json$/.test(file))
      .map((file) => [file.slice(0, -5), readJson(join(dir, file))]),
  );
}

export function editGlobalConfig(edit: (stored: Record<string, unknown>) => void): void {
  const stored = readJson(globalConfigPath());
  edit(stored);
  mkdirSync(home(), { recursive: true });
  writeFileSync(globalConfigPath(), `${JSON.stringify(stored, null, 2)}\n`, { mode: 0o600 });
  chmodSync(globalConfigPath(), 0o600);
}

/** Secret patterns that should never be shown to the user. */
const SECRET_PATTERNS = [
  /sk-[A-Za-z0-9]{20,}/g,        // OpenAI-style keys
  /sk-or-[A-Za-z0-9]{20,}/g,     // OpenRouter keys
  /sk-ant-[A-Za-z0-9]{20,}/g,    // Anthropic keys
  /sk-proj-[A-Za-z0-9]{20,}/g,   // Anthropic project keys
  /pplx-[A-Za-z0-9]{20,}/g,      // Perplexity keys
  /ghp_[A-Za-z0-9]{36,}/g,       // GitHub tokens
  /gho_[A-Za-z0-9]{36,}/g,       // GitHub OAuth
  /github_pat_[A-Za-z0-9_]{20,}/g, // GitHub fine-grained PATs
  /xai-[A-Za-z0-9]{20,}/g,       // xAI keys
  /access_token=([^\s&]+)/g,     // OAuth tokens in URLs
  /"access_token"\s*:\s*"([^"]+)"/g, // OAuth tokens in JSON
];

/** Redact secrets from text before showing it to the user. */
export function redact(text: string): string {
  let out = text;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, (match) => {
      // Preserve the prefix (e.g. "sk-") but mask the rest
      const prefix = match.slice(0, 5);
      return prefix + "****REDACTED****";
    });
  }
  return out;
}

/** Whether a model spec uses a free provider.
 *  For opencode models, the model part is checked against the freeProviders list.
 *  For other adapters (gemini, antigravity, etc.), the adapter name itself is checked. */
export function isFreeModel(model: string, freeProviders: string[]): boolean {
  const [adapter, modelPart] = splitSpec(model);
  if (adapter === "opencode") {
    return freeProviders.some((p) => modelPart.startsWith(p + "/") || modelPart.startsWith(p + ":"));
  }
  return freeProviders.includes(adapter);
}

/** Substitutes non-free models with freeFallback when freeOnly is on. Returns the resolved config. */
export function resolveFreeModels(config: Config): Config {
  if (!config.freeOnly) return config;
  const resolved = { ...config };
  const resolveModel = (model: string): string =>
    isFreeModel(model, config.freeProviders ?? []) ? model : config.freeFallback ?? model;
  resolved.planner = resolveModel(config.planner);
  resolved.reviewer = resolveModel(config.reviewer);
  resolved.escalation = resolveModel(config.escalation);
  resolved.fallback = resolveModel(config.fallback);
  resolved.workers = config.workers.map(resolveModel);
  return resolved;
}

/** Throws if config contains invalid values that would fail at runtime. */
export function validateConfig(config: Config): void {
  const problems: string[] = [];

  for (const [name, server] of Object.entries(config.mcp)) {
    if ("url" in server) {
      try {
        new URL(server.url);
      } catch {
        problems.push(`MCP server "${name}" has an invalid URL: ${server.url}`);
      }
      if (server.token !== undefined && (typeof server.token !== "string" || server.token.length === 0)) {
        problems.push(`MCP server "${name}" has an empty token`);
      }
      if (server.headers !== undefined && typeof server.headers !== "object") {
        problems.push(`MCP server "${name}" headers must be an object`);
      }
    } else {
      if (!Array.isArray(server.command) || server.command.length === 0) {
        problems.push(`MCP server "${name}" command must be a non-empty array`);
      }
      if (server.env !== undefined && typeof server.env !== "object") {
        problems.push(`MCP server "${name}" environment must be an object`);
      }
    }
  }

  for (const [key, value] of Object.entries(config.limits)) {
    if (typeof value !== "number" || value <= 0) {
      problems.push(`limits.${key} must be a positive number, got ${JSON.stringify(value)}`);
    }
  }

  if (config.shell !== "ask" && config.shell !== "allow" && config.shell !== "deny" && config.shell !== "dangerous") {
    problems.push(`shell must be "ask", "allow", "deny" or "dangerous", got ${JSON.stringify(config.shell)}`);
  }

  for (const model of [config.planner, config.reviewer, config.escalation, config.fallback, ...config.workers]) {
    try {
      splitSpec(model);
    } catch {
      problems.push(`invalid model spec: ${model}`);
    }
  }

  if (config.freeOnly) {
    const freeProviders = config.freeProviders ?? [];
    for (const model of [config.planner, config.reviewer, config.escalation, config.fallback, ...config.workers]) {
      if (!isFreeModel(model, freeProviders)) {
        if (!config.freeFallback) {
          problems.push(`freeOnly is on but "${model}" is not from a free provider and no freeFallback is set`);
        }
      }
    }
  }

  if (problems.length > 0) {
    throw new Error(`Invalid config:\n  ${problems.join("\n  ")}`);
  }
}

/**
 * Whether "dangerous" mode may run a command without asking. Models can write to the
 * folder, so only commands that cannot be swapped for a file in it are listed: on
 * Windows cmd's own (it looks in the folder before PATH), elsewhere the basic readers.
 * Git is left out because settings in the folder can make it start programs.
 */
export function isReadOnly(command: string, platform: string = process.platform): boolean {
  const windows = platform === "win32";
  // Nothing that chains, redirects, expands or matches by pattern.
  if (/[;&|<>`$()^%!*?\[\]{}~\r\n]/.test(command)) return false;
  // sh reads "\\." as ".", which would get a path past the checks below.
  if (!windows && command.includes("\\")) return false;
  // Quotes are dropped first, so they cannot hide a path.
  const [program, ...args] = command.replace(/["']/g, "").trim().split(/\s+/);
  const outside = (arg: string) => /\.\.|\.env|[A-Za-z]:|^[\\/]|=[\\/]/i.test(arg);
  return (windows ? ["dir", "type"] : ["ls", "pwd", "cat", "head", "tail", "wc"]).includes(program) && !args.some(outside);
}

/** "opencode:ollama/x:cloud" -> ["opencode", "ollama/x:cloud"] */
export function splitSpec(spec: string): [adapter: string, model: string] {
  const at = spec.indexOf(":");
  if (at < 1 || at === spec.length - 1) throw new Error(`A model looks like "claude:sonnet" or "opencode:provider/model", not "${spec}".`);
  return [spec.slice(0, at), spec.slice(at + 1)];
}
