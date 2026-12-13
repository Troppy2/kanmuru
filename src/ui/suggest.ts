/** Every "/" command, and what can follow it. */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { findOpencode } from "../adapters/opencode.ts";
import { EFFORTS, EFFORT_ROLES, projectSuggests, type Config, type EffortRole } from "../config.ts";
import { runProcess } from "../proc.ts";
import { customCommands } from "../project.ts";
import { allSkills, type Skill } from "../skills.ts";
import type { Task } from "../types.ts";
import type { Choice, Command } from "./screen.ts";
import { clean } from "./style.ts";
import { shortModel } from "./views.ts";

export interface Context {
  repo: string;
  settings: () => Config;
  tasks: () => Task[];
  refresh: () => void;
}

const words = (...texts: string[]): Choice[] => texts.map((text) => ({ text }));

/** Likely test and setup commands, from what is in the project and its folders. */
export function detected(repo: string): { test: string[]; setup: string[] } {
  const asked = projectSuggests(repo);
  const found = guessed(repo);
  const first = (own: string | undefined, rest: string[]) => [...new Set(own ? [own, ...rest] : rest)];
  return { test: first(asked.test, found.test), setup: first(asked.setup, found.setup) };
}

function guessed(repo: string): { test: string[]; setup: string[] } {
  const found = { test: [] as string[], setup: [] as string[] };
  let folders: string[] = [];
  try {
    folders = readdirSync(repo, { withFileTypes: true })
      // The name goes into a shell command, so only plain names are used.
      .filter((e) => e.isDirectory() && /^[\p{L}\p{N}_][\p{L}\p{N}_ .-]*$/u.test(e.name) && e.name !== "node_modules")
      .map((e) => e.name);
  } catch {}
  for (const folder of ["", ...folders]) {
    const has = (file: string) => existsSync(join(repo, folder, file));
    const into = !folder ? "" : `cd ${folder.includes(" ") ? `"${folder}"` : folder} && `;
    if (has("package.json")) {
      try {
        const script: unknown = JSON.parse(readFileSync(join(repo, folder, "package.json"), "utf8")).scripts?.test;
        if (typeof script === "string" && !script.includes("no test specified")) {
          found.test.push(`${into}npm test`);
          found.setup.push(`${into}${has("package-lock.json") ? "npm ci" : "npm install"}`);
        }
      } catch {}
    }
    if (has("pytest.ini") || (has("tests") && (has("requirements.txt") || has("pyproject.toml")))) {
      found.test.push(`${into}pytest`);
      if (has("requirements.txt")) found.setup.push(`${into}pip install -r requirements.txt`);
    }
  }
  return found;
}

export function commandList(context: Context): Command[] {
  const built = builtIn(context);
  const taken = new Set(built.map((c) => c.name));
  const own = customCommands(context.repo)
    .filter((c) => !taken.has(c.name))
    .map((c): Command => ({
      name: c.name,
      hint: clean(c.description),
      needsArgs: c.body.includes("$ARGUMENTS"),
      wholeLine: true,
      args: () => ({ choices: [], usage: c.body.includes("$ARGUMENTS") ? "<arguments>" : "" }),
    }));
  return [...built, ...own];
}

function builtIn(context: Context): Command[] {
  const { repo, settings } = context;
  let skills: Skill[] | undefined;
  let openModels: string[] | undefined;

  /** OpenCode takes a moment to list its models, so they arrive after the first look. */
  const models = (): Choice[] => {
    if (!openModels) {
      openModels = [];
      void Promise.resolve()
        .then(() => runProcess(findOpencode(settings().opencodePath), ["models"], { cwd: homedir(), timeoutMs: 60_000 }))
        .then((listed) => {
          openModels = listed.stdout.split("\n").map((m) => m.trim()).filter((m) => m.includes("/")).map((m) => `opencode:${m}`);
          context.refresh();
        })
        .catch(() => {});
    }
    return words(...new Set(["claude:opus", "claude:sonnet", "claude:haiku", "claude:fable", ...settings().workers, ...openModels]));
  };
  const skill = (): Choice[] => (skills ??= allSkills(repo, settings().skills.dirs)).map((s) => ({ text: s.name, hint: clean(s.description) }));

  const model: Command["args"] = (before) => {
    const now = settings();
    if (!before.length) {
      return {
        choices: [
          { text: "lead", hint: `plans the work, now ${shortModel(now.planner)}` },
          { text: "reviewer", hint: `checks the work, now ${shortModel(now.reviewer)}` },
          { text: "escalation", hint: `takes over hard tasks, now ${shortModel(now.escalation)}` },
          { text: "fallback", hint: `stands in, now ${shortModel(now.fallback)}` },
          { text: "add", hint: "another worker" },
          { text: "remove", hint: "a worker" },
        ],
      };
    }
    if (before.length > 1) return { choices: [] };
    return { choices: before[0] === "remove" ? words(...now.workers) : models() };
  };

  const effort: Command["args"] = (before) => {
    const now = settings().effort;
    if (!before.length) {
      return { choices: ["all", ...EFFORT_ROLES].map((role) => ({ text: role, hint: role === "all" ? "every role" : `now ${now[role as EffortRole] ?? "default"}` })) };
    }
    return { choices: before.length === 1 ? words(...EFFORTS, "default") : [] };
  };

  const skillArgs: Command["args"] = (before) => {
    const [action] = before;
    if (!action) return { choices: words("list", "hide", "show", "pin", "unpin") };
    const pinning = action === "pin" || action === "unpin";
    if (before.length === 1) {
      const set = settings().skills;
      if (action === "show") return { choices: words(...set.hidden) };
      if (action === "unpin") return { choices: words(...new Set([...set.lead, ...set.workers, ...set.reviewer])) };
      return { choices: skill() };
    }
    if (pinning && before.length === 2) return { choices: words("--for") };
    return { choices: pinning && before.length === 3 ? words("lead", "workers", "reviewer") : [] };
  };

  return [
    { name: "help", hint: "every command and key" },
    { name: "plan", hint: "questions, then a spec", wholeLine: true, args: () => ({ choices: [], usage: "<what to spec>" }) },
    { name: "loop", hint: "work in rounds until the goal is met", wholeLine: true, args: () => ({ choices: [], usage: "<goal>" }) },
    { name: "mode", hint: "build, plan or loop (also Shift+Tab)", wholeLine: true, args: () => ({ choices: words("build", "plan", "loop") }) },
    { name: "agent", hint: "send a sub-agent to look into something", needsArgs: true, wholeLine: true, args: () => ({ choices: [], usage: "[model] <question>" }) },
    { name: "agents", hint: "who has worked, and what they are doing" },
    { name: "windows", hint: "split screen: watch every model" },
    { name: "skip", hint: "give up on a slow model and use another", wholeLine: true, args: () => ({ choices: [], usage: "[task number or a1]" }) },
    { name: "status", hint: "what each task is doing" },
    {
      name: "answer",
      hint: "reply to a waiting task",
      needsArgs: true,
      args: (before) => {
        if (before.length) return { choices: [], usage: "your answer" };
        const open = context.tasks().filter((t) => t.status === "waiting" || t.status === "failed");
        return { choices: open.map((t) => ({ text: String(t.id), hint: clean(t.title) })), usage: "<task> your answer" };
      },
    },
    { name: "stop", hint: "stop the run (also Esc)" },
    { name: "resume", hint: "carry on the last run" },
    { name: "diff", hint: "files the last run changed" },
    { name: "take", hint: "merge the last run into your branch" },
    { name: "report", hint: "the last run's report" },
    { name: "usage", hint: "tokens, cost and savings across all runs" },
    { name: "model", hint: "who does what, and changing it", args: model },
    { name: "models", hint: "models OpenCode can use" },
    { name: "effort", hint: "how hard each role thinks", args: effort },
    { name: "test", hint: "how to check the work", wholeLine: true, args: () => ({ choices: words(...detected(repo).test), usage: "<command>" }) },
    { name: "notest", hint: "skip tests" },
    { name: "setup", hint: "run once per copy, such as npm ci", wholeLine: true, args: () => ({ choices: words(...detected(repo).setup), usage: "<command>" }) },
    { name: "add-dir", hint: "share a folder outside this project", wholeLine: true, args: () => ({ choices: [], usage: "<folder>" }) },
    { name: "shell", hint: "whether the team may run commands", wholeLine: true, args: () => ({ choices: words("ask", "allow", "deny"), usage: "<ask|allow|deny>" }) },
    { name: "skill", hint: "choose which skills agents see", needsArgs: true, args: skillArgs },
    {
      name: "mcp",
      hint: "give workers an MCP server",
      needsArgs: true,
      args: (before) => {
        if (!before.length) return { choices: words("add", "remove") };
        if (before[0] === "remove") return { choices: before.length === 1 ? words(...Object.keys(settings().mcp)) : [] };
        return { choices: [], usage: ["name", "url, or -- command", ""][before.length - 1] };
      },
    },
    { name: "config", hint: "show the settings in use" },
    { name: "init", hint: "make this project a .kanmuru folder" },
    { name: "clear", hint: "clear the screen" },
    { name: "exit", hint: "leave" },
  ];
}
