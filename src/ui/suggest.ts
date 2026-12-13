/** Every "/" command, and what can follow it. */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { findOpencode } from "../adapters/opencode.ts";
import { findGemini } from "../adapters/gemini.ts";
import { findGroq } from "../adapters/groq.ts";
import { findOpenRouter } from "../adapters/openrouter.ts";
import { EFFORTS, EFFORT_ROLES, profiles, projectSuggests, testedModels, type Config, type EffortRole } from "../config.ts";
import { runProcess } from "../proc.ts";
import { customCommands } from "../project.ts";
import { allSkills, type Skill } from "../skills.ts";
import type { RunState, Task } from "../types.ts";
import type { Choice, Command } from "./screen.ts";
import { clean } from "./style.ts";
import { shortModel } from "./views.ts";

export interface Context {
  repo: string;
  settings: () => Config;
  tasks: () => Task[];
  refresh: () => void;
  /** What there is to act on, so the menu can leave out the rest. */
  now?: () => { running: boolean; side: boolean; seats: number; last?: RunState };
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

export const MODES = ["solo", "build", "plan", "ask", "debug", "review", "race", "loop"] as const;
export type Mode = (typeof MODES)[number];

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
  let geminiModels: string[] | undefined;
  let groqModels: string[] | undefined;
  let openrouterModels: string[] | undefined;

  /** OpenCode takes a moment to list its models, so they arrive after the first look. */
  const models = (): Choice[] => {
    const tested = testedModels();
    if (tested.length) {
      const claude = ["claude:opus", "claude:sonnet", "claude:haiku", "claude:fable"].map((text) => ({ text }));
      return [...claude, ...tested.map((t) => ({ text: t.model, hint: `${t.seconds}s${t.lead ? "" : ", worker only"}` }))];
    }
    if (!openModels) {
      openModels = [];
      void Promise.resolve()
        .then(() => runProcess(findOpencode(settings().opencodePath), ["models"], { cwd: homedir(), timeoutMs: 60_000 }))
        .then((listed) => {
          openModels = listed.stdout.split("\n").flatMap((line) => line.split(",").map((m) => m.trim()).filter((m) => m.includes("/"))).map((m) => `opencode:${m}`);
          context.refresh();
        })
        .catch(() => {});
    }
    if (!geminiModels) {
      geminiModels = [];
      void Promise.resolve()
        .then(() => runProcess(findGemini(settings().geminiPath), ["models"], { cwd: homedir(), timeoutMs: 60_000 }))
        .then((listed) => {
          geminiModels = listed.stdout.split("\n").map((m) => m.trim()).filter((m) => m && !m.startsWith("|") && !m.startsWith("Available") && !m.startsWith("Description") && !m.startsWith("Context")).map((m) => m.split(/\s+/)[0]).filter((m) => m && m !== "auto").map((m) => `gemini:${m}`);
          context.refresh();
        })
        .catch(() => {});
    }
    if (!groqModels) {
      groqModels = [];
      void Promise.resolve()
        .then(() => runProcess(findGroq(settings().groqPath), ["--help"], { cwd: homedir(), timeoutMs: 30_000 }))
        .then(() => {
          // Groq Code CLI doesn't have a models list command, so offer common free models
          groqModels = ["groq:deepseek-r1-distill-llama-70b", "groq:llama-3.3-70b-versatile", "groq:llama-3.1-8b-instant", "groq:gemma2-9b-it"].map((m) => m);
          context.refresh();
        })
        .catch(() => {});
    }
    if (!openrouterModels) {
      openrouterModels = [];
      void Promise.resolve()
        .then(() => runProcess(findOpenRouter(settings().openrouterPath), ["models", "list", "--json"], { cwd: homedir(), timeoutMs: 60_000 }))
        .then((listed) => {
          try {
            const parsed = JSON.parse(listed.stdout);
            const models = Array.isArray(parsed) ? parsed : parsed.data ?? [];
            openrouterModels = models.slice(0, 20).map((m: any) => `openrouter:${m.id ?? m.name ?? m}`).filter(Boolean);
          } catch {
            openrouterModels = [];
          }
          context.refresh();
        })
        .catch(() => {});
    }
    return words(...new Set(["claude:opus", "claude:sonnet", "claude:haiku", "claude:fable", ...settings().workers, ...openModels, ...geminiModels, ...groqModels, ...openrouterModels]));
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

  const now = () => context.now?.() ?? { running: false, side: false, seats: 0, last: undefined };
  const idleRun = () => (now().running ? undefined : now().last);
  const shortcut = (name: string, hint: string, usage: string): Command => ({ name, hint, minor: true, wholeLine: true, args: () => ({ choices: [], usage }) });

  const listed: Command[] = [
    { name: "help", hint: "every command and key" },
    { name: "mode", hint: "what a goal does (also Shift+Tab)", wholeLine: true, args: () => ({ choices: words(...MODES) }) },
    shortcut("solo", "one model works right in this folder", "<what to do>"),
    shortcut("plan", "questions, then a spec", "<what to spec>"),
    shortcut("ask", "answers, no changes", "<question>"),
    shortcut("debug", "reproduce a bug, then fix it", "<what's broken>"),
    shortcut("review", "critique your uncommitted changes", "[what to look at]"),
    shortcut("race", "two workers each, the critic picks", "<goal>"),
    shortcut("loop", "work in rounds until the goal is met", "<goal>"),
    { name: "agent", hint: "send a helper to look, or list them", wholeLine: true, args: () => ({ choices: [], usage: "[model] <question>" }) },
    { name: "agents", hint: "who has worked, and what they are doing", minor: true },
    { name: "windows", hint: "split screen: watch every model", when: () => now().seats > 0 },
    { ...shortcut("skip", "give up on a slow model", "[task number or a1]") },
    { name: "status", hint: "what each task is doing", when: () => now().running || Boolean(now().last) },
    {
      name: "answer",
      hint: "reply to a waiting task",
      needsArgs: true,
      when: () => context.tasks().some((t) => t.status === "waiting" || t.status === "failed"),
      args: (before) => {
        if (before.length) return { choices: [], usage: "your answer" };
        const open = context.tasks().filter((t) => t.status === "waiting" || t.status === "failed");
        return { choices: open.map((t) => ({ text: String(t.id), hint: clean(t.title) })), usage: "<task> your answer" };
      },
    },
    { name: "stop", hint: "stop the run (also Esc)", when: () => now().running || now().side },
    { name: "resume", hint: "carry on the last run", when: () => Boolean(idleRun()) && idleRun()!.status !== "finished" },
    { name: "diff", hint: "files the last run changed", when: () => Boolean(idleRun()?.branch) },
    { name: "take", hint: "merge the last run into your branch", when: () => Boolean(idleRun()?.branch) && idleRun()!.isGit !== false },
    { name: "report", hint: "the last run's report", minor: true },
    { name: "usage", hint: "tokens, cost and savings across all runs" },
    { name: "model", hint: "who does what, and changing it", args: model },
    { name: "profile", hint: "switch every role's model at once", minor: true, args: (before) => ({ choices: before.length ? [] : Object.entries(profiles()).map(([text, p]) => ({ text, hint: clean(String(p.about ?? "")) })) }) },
    { name: "models", hint: "models OpenCode can use", minor: true },
    { name: "effort", hint: "how hard each role thinks", args: effort },
    { name: "test", hint: "how to check the work", minor: true, wholeLine: true, args: () => ({ choices: words(...detected(repo).test), usage: "<command>" }) },
    { name: "notest", hint: "skip tests", minor: true },
    { name: "setup", hint: "run once per copy, such as npm ci", minor: true, wholeLine: true, args: () => ({ choices: words(...detected(repo).setup), usage: "<command>" }) },
    { name: "add-dir", hint: "share a folder outside this project", wholeLine: true, args: () => ({ choices: [], usage: "<folder>" }) },
    { name: "shell", hint: "whether the team may run commands", wholeLine: true, args: () => ({ choices: words("ask", "allow", "dangerous", "deny"), usage: "<ask|allow|dangerous|deny>" }) },
    { name: "skill", hint: "choose which skills agents see", minor: true, needsArgs: true, args: skillArgs },
    {
      name: "mcp",
      hint: "give workers an MCP server",
      minor: true,
      needsArgs: true,
      args: (before) => {
        if (!before.length) return { choices: words("add", "remove") };
        if (before[0] === "remove") return { choices: before.length === 1 ? words(...Object.keys(settings().mcp)) : [] };
        return { choices: [], usage: ["name", "url, or -- command", ""][before.length - 1] };
      },
    },
    { name: "config", hint: "show the settings in use", minor: true },
    { name: "init", hint: "make this project a .kanmuru folder", minor: true },
    {
      name: "settings",
      hint: "tests, setup, skills, MCP servers",
      args: (before) => {
        if (!before.length) return { choices: words("test", "setup", "skill", "mcp", "init") };
        if (before[0] === "skill" || before[0] === "mcp") return listed.find((c) => c.name === before[0])!.args!(before.slice(1));
        return { choices: [] };
      },
    },
    { name: "clear", hint: "clear the screen" },
    { name: "exit", hint: "leave" },
  ];
  return listed;
}
