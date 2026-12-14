#!/usr/bin/env node
import { homedir } from "node:os";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { claudeAdapter } from "./adapters/claude.ts";
import { antigravityAdapter, findAntigravity } from "./adapters/antigravity.ts";
import { geminiAdapter, findGemini } from "./adapters/gemini.ts";
import { groqAdapter, findGroq } from "./adapters/groq.ts";
import { openRouterAdapter, findOpenRouter, openRouterLogin } from "./adapters/openrouter.ts";
import { findOpencode, opencodeAdapter, opencodeLogin } from "./adapters/opencode.ts";
import { antigravityLogin } from "./adapters/antigravity.ts";
import { geminiLogin } from "./adapters/gemini.ts";
import { editGlobalConfig, globalConfigPath, loadConfig, projectSuggests, redact, splitSpec, DEFAULTS, EFFORTS, EFFORT_ROLES, profiles, testedModels, type Config, type EffortRole, type McpServer } from "./config.ts";
import { repoRoot, tryGit } from "./git.ts";
import { killAll, runProcess } from "./proc.ts";
import { report, status, usageReport } from "./report.ts";
import { createRun, execute } from "./runner.ts";
import { initProject } from "./project.ts";
import { refuse } from "./refs.ts";
import { allSkills, availableSkills, readSkill } from "./skills.ts";
import { allRuns, latestRun, runDir, saveState, writeAnswer } from "./store.ts";
import { clean } from "./ui/style.ts";
import type { Adapter, RunState } from "./types.ts";

const HELP = `kanmuru: Claude leads, smaller models do the work.

  kanmuru                        open a session: type goals, watch the work
  kanmuru run "goal" [--test "npm test"] [--setup "npm ci"] [--no-test]
                     [--loop] [--read <folder outside the project>]
  kanmuru status                 what is happening now
  kanmuru report                 done, waiting, failed, tokens
  kanmuru usage                  tokens, cost and savings across all runs
  kanmuru answer <task> "text"   reply to a task that is waiting
  kanmuru resume                 carry on the last run

  kanmuru init                   make a .kanmuru folder for this project
  kanmuru config                 show the settings in use
  kanmuru models [filter]        models OpenCode can use
  kanmuru model                          which model does what
  kanmuru model list                     models that passed a test run
  kanmuru profile [name]                 list your model profiles, or switch to one
  kanmuru model lead|reviewer|escalation|fallback <adapter:model>
  kanmuru model add <adapter:model>      add a worker
  kanmuru model remove <adapter:model>
  kanmuru effort <role|all> <low|medium|high|xhigh|max|default>   how hard it thinks
  kanmuru shell <ask|allow|dangerous|deny>          whether workers may run shell commands
  kanmuru bypass <on|off>                           run tools without asking (secrets stay closed, push still asks)
  kanmuru mcp add <name> <url>           give the lead and workers an MCP server
  kanmuru mcp add <name> -- <command...>
  kanmuru mcp login <name>               sign OpenCode models in to it
  kanmuru mcp remove <name>
  kanmuru antigravity                    show Antigravity settings
  kanmuru antigravity login <name>       sign Antigravity models in to a server
  kanmuru gemini                         show Gemini settings
  kanmuru gemini login <name>            sign Gemini models in to Google
  kanmuru groq                           show Groq settings
  kanmuru groq login <name>              sign Groq models in (set GROQ_API_KEY)
  kanmuru openrouter                     show OpenRouter settings
  kanmuru openrouter login <name>        sign OpenRouter models in to OpenRouter
  kanmuru free on                        only use free-model providers
  kanmuru free off                       allow any model provider
  kanmuru free fallback <adapter:model>  free model to fall back to
  kanmuru free                           show free-model settings
  kanmuru skill list                     your skills, opened only when needed
  kanmuru skill hide <name>              never offer it (show <name> undoes it)
  kanmuru skill pin <name> [--for workers|lead|reviewer]   always include it
  kanmuru skill unpin <name> [--for ...]

Settings: ~/.kanmuru/config.json, or kanmuru.config.json in a project.
Use --repo <path> to point at another project.`;

type Say = (line: string) => void;

export function adapters(config: Config, id: string): Record<string, Adapter> {
  const used = new Set([config.planner, config.reviewer, config.escalation, config.fallback, ...config.workers].map((s) => splitSpec(s)[0]));
  const made: Record<string, Adapter> = {};
  if (used.has("claude")) made.claude = claudeAdapter(config, runDir(id));
  if (used.has("opencode")) made.opencode = opencodeAdapter(config);
  if (used.has("antigravity")) made.antigravity = antigravityAdapter(config);
  if (used.has("gemini")) made.gemini = geminiAdapter(config);
  if (used.has("groq")) made.groq = groqAdapter(config);
  if (used.has("openrouter")) made.openrouter = openRouterAdapter(config);
  const unknown = [...used].filter((name) => !made[name]);
  if (unknown.length) throw new Error(`No adapter for "${unknown.join(", ")}". Use claude, opencode, antigravity, gemini, groq or openrouter.`);
  return made;
}

async function work(state: RunState, config: Config, say: Say): Promise<void> {
  say(`Lead: ${config.planner}. Workers: ${config.workers.join(", ")}.`);
  say(config.test ? `Tests: ${config.test}` : "No tests: the review is the only check.");
  say(`Skills offered: ${availableSkills(state.repo, config.skills).length}, opened only when needed.`);
  for (const role of ["lead", "workers", "reviewer"] as const) {
    if (config.skills[role].length) say(`Pinned for ${role}: ${config.skills[role].join(", ")}`);
  }
  if (Object.keys(config.mcp).length) say(`The lead and workers can use MCP: ${Object.keys(config.mcp).join(", ")}`);
  process.once("SIGINT", () => {
    killAll();
    state.status = "stopped";
    state.stopReason = "you stopped it";
    saveState(state);
    process.exit(130);
  });
  await execute(state, { config, adapters: adapters(config, state.id), log: say });
  say(`\n${report(state)}`);
}

async function project(path: string): Promise<string> {
  try {
    return await repoRoot(path);
  } catch {
    // Not a git repo: kanmuru can still work by copying files into work folders.
    return path;
  }
}

function lastRun(repo: string): RunState {
  const state = latestRun(repo);
  if (!state) throw new Error("There is no run for this project yet.");
  return state;
}

/** What you call each role, and its name in the config file. */
const ROLES = { lead: "planner", reviewer: "reviewer", escalation: "escalation", fallback: "fallback" } as const;

/** Claude models are trusted. Others must be on the tested list, if there is one. */
function checkSpec(spec: string, lead = false): void {
  const [adapter] = splitSpec(spec);
  if (!adapter || !/^[a-z0-9-]+$/i.test(adapter)) throw new Error(`Invalid model spec "${spec}". Use "<adapter>:<model>", e.g. "claude:sonnet".`);
  const tested = testedModels();
  if (adapter === "claude" || !tested.length) return;
  const found = tested.find((t) => t.model === spec.split("#")[0]);
  if (!found) throw new Error(`"${spec}" has not passed a test run. See: kanmuru model list`);
  if (lead && !found.lead) throw new Error(`"${spec}" passed as a worker, but not as lead. See: kanmuru model list`);
}

const testedList = () =>
  [
    "Tested in Kanmuru (any claude: model also works):",
    ...testedModels().map((t) => `  ${t.model.padEnd(66)}${String(t.seconds).padStart(5)}s  ${t.lead ? "lead or worker" : "worker"}`),
  ].join("\n");

const PROFILE_KEYS = ["planner", "reviewer", "escalation", "fallback", "workers", "effort"];

const roleList = (config: Config) => {
  const row = (role: EffortRole, models: string, about = "") => {
    const level = config.effort[role];
    return `${role.padEnd(12)}${models}${level ? `  [${level} effort]` : ""}${about ? `  (${about})` : ""}`;
  };
  return [
    row("lead", config.planner),
    row("workers", config.workers.join(", ")),
    row("reviewer", config.reviewer),
    row("escalation", config.escalation, "takes a task the workers could not do"),
    row("fallback", config.fallback, "stands in for a model that cannot run"),
  ].join("\n");
};

function editWorkers(action: string, spec: string): void {
  splitSpec(spec);
  editGlobalConfig((stored) => {
    const workers = (stored.workers as string[] | undefined) ?? DEFAULTS.workers;
    const rest = workers.filter((w) => w !== spec);
    stored.workers = action === "add" ? [...rest, spec] : rest;
    if ((stored.workers as string[]).length === 0) throw new Error("Keep at least one worker.");
  });
}

/** A remote server that answers "who are you?" needs a sign-in. */
async function needsSignIn(url: string): Promise<boolean> {
  try {
    const hello = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "kanmuru", version: "1" } } };
    const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify(hello), signal: AbortSignal.timeout(5000) });
    return response.status === 401;
  } catch {
    return false;
  }
}

export async function main(argv: string[], out: Say = (line) => console.log(line)): Promise<void> {
  const say: Say = (line) => out(clean(line));
  // Everything after "--" is an MCP server's own command line.
  const split = argv.indexOf("--");
  const own = split < 0 ? argv : argv.slice(0, split);
  const rest = split < 0 ? [] : argv.slice(split + 1);
  const { values, positionals } = parseArgs({
    args: own,
    allowPositionals: true,
    options: {
      repo: { type: "string", default: process.cwd() },
      test: { type: "string" },
      setup: { type: "string" },
      "no-test": { type: "boolean" },
      loop: { type: "boolean" },
      read: { type: "string", multiple: true },
      for: { type: "string", default: "workers" },
      help: { type: "boolean", short: "h" },
      continue: { type: "boolean", short: "c" },
      bypass: { type: "boolean" },
    },
  });
  const [command, a, b, c] = positionals;
  const path = resolve(values.repo);
  if (!command && !values.help && process.stdin.isTTY && process.stdout.isTTY) {
    const { shell } = await import("./shell.ts");
    return shell({ repo: await project(path), continue: values.continue, bypass: values.bypass });
  }
  if (!command || values.help) return say(HELP);

  switch (command) {
    // What the VS Code extension talks to.
    case "serve": {
      const { serve } = await import("./serve.ts");
      return serve({ repo: await project(path) });
    }
    case "run": {
      if (!a) throw new Error('Say what to do: kanmuru run "goal"');
      const repo = await project(path);
      const config = loadConfig(repo);
      if (values.test) config.test = values.test;
      if (values.setup) config.setup = values.setup;
      if (values["no-test"]) config.test = undefined;
      else if (!config.test) {
        const asked = projectSuggests(repo).test;
        const hint = asked ? ` This project's file suggests: ${asked}` : "";
        throw new Error(`Give a test command with --test "...", or pass --no-test.${hint}`);
      }
      const proposed = projectSuggests(repo).setup;
      if (proposed && !config.setup) say(`Not run: this project's file suggests --setup "${proposed}".`);
      const dirty = await tryGit(repo, "status", "--porcelain");
      if (dirty.stdout.trim()) say("Note: uncommitted changes are not included. Workers start from the last commit.");
      const refs = (values.read ?? []).map((folder) => resolve(folder));
      for (const folder of refs) {
        const why = refuse(folder);
        if (why) throw new Error(`Cannot share ${folder}: ${why}.`);
      }
      const state = await createRun(repo, a);
      // Saved so `resume` uses the same commands.
      state.commands = { test: config.test, setup: config.setup };
      if (refs.length) state.refs = refs;
      if (values.loop) state.loop = { round: 1, max: config.limits.rounds };
      saveState(state);
      return work(state, config, say);
    }
    case "resume": {
      const repo = await project(path);
      const state = lastRun(repo);
      const config = { ...loadConfig(repo), ...state.commands };
      return work(state, config, say);
    }
    case "usage":
      return say(usageReport(allRuns(), await project(path).catch(() => path)));
    case "status":
      return say(status(lastRun(await project(path))));
    case "report":
      return say(report(lastRun(await project(path))));
    case "answer": {
      const state = lastRun(await project(path));
      const task = state.tasks.find((t) => t.id === Number(a));
      if (!task || !b) throw new Error('Use: kanmuru answer <task> "your answer"');
      writeAnswer(state.id, task.id, b);
      return say(state.status === "running" ? "Sent. The run will pick it up." : "Saved. Run: kanmuru resume");
    }
    case "config":
      say(`File: ${globalConfigPath()}`);
      return say(redact(JSON.stringify(loadConfig(path), null, 2)));
    case "models": {
      if (testedModels().length && !a) return say(testedList());
      const listed = await runProcess(findOpencode(loadConfig(path).opencodePath), ["models"], { cwd: homedir(), timeoutMs: 60_000 });
      return say(listed.stdout.split("\n").filter((m) => !a || m.includes(a)).map((m) => (m ? `opencode:${m}` : m)).join("\n"));
    }
    case "model":
    case "models": {
      const config = loadConfig(path);
      if (!a) return say(roleList(config));
      if (a === "list") {
        if (testedModels().length) return say(testedList());
        const rows: string[] = [];
        // Show currently configured models first
        const configured: string[] = [];
        if (config.planner) configured.push(`lead: ${config.planner}`);
        if (config.reviewer) configured.push(`review: ${config.reviewer}`);
        if (config.escalation) configured.push(`escalation: ${config.escalation}`);
        if (config.fallback) configured.push(`fallback: ${config.fallback}`);
        if (config.workers.length) configured.push(`workers: ${config.workers.join(", ")}`);
        if (configured.length) rows.push(`  ${"configured".padEnd(12)} ${configured.join("; ")}`);
        // Query each installed CLI for its models
        for (const [cmd, args] of [
          ["claude", ["models"]],
          ["opencode", ["models"]],
          ["antigravity", ["models"]],
          ["gemini", ["models"]],
          ["groq", []],
          ["openrouter", ["models", "list", "--json"]],
        ]) {
          try {
            let program: string;
            if (cmd === "claude") program = "claude";
            else if (cmd === "opencode") program = findOpencode(config.opencodePath);
            else if (cmd === "antigravity") program = findAntigravity(config.antigravityPath);
            else if (cmd === "gemini") program = findGemini(config.geminiPath);
            else if (cmd === "groq") program = findGroq(config.groqPath);
            else program = findOpenRouter(config.openrouterPath);
            
            // Groq Code CLI doesn't have a models subcommand
            if (cmd === "groq") {
              rows.push(`  ${cmd.padEnd(12)} installed (models set via -m flag)`);
              continue;
            }
            
            const listed = await runProcess(program, args, { cwd: homedir(), timeoutMs: 30_000 });
            let models: string[];
            if (cmd === "openrouter") {
              const parsed = JSON.parse(listed.stdout);
              const arr = Array.isArray(parsed) ? parsed : parsed.data ?? [];
              models = arr.slice(0, 10).map((m: any) => m.id ?? m.name ?? String(m));
            } else {
              models = listed.stdout.split("\n").map((m) => m.trim()).filter(Boolean);
            }
            rows.push(`  ${cmd.padEnd(12)} ${models.join(", ")}`);
          } catch {
            rows.push(`  ${cmd.padEnd(12)} not installed`);
          }
        }
        return say(`Available models per adapter:\n${rows.join("\n")}`);
      }
      const role = Object.hasOwn(ROLES, a) ? ROLES[a as keyof typeof ROLES] : undefined;
      if (!b || (!role && a !== "add" && a !== "remove")) {
        throw new Error("Use: kanmuru model lead|reviewer|escalation|fallback|add|remove <adapter:model>");
      }
      // Removing is allowed for any name, so a bad entry can always be taken out.
      if (a !== "remove") checkSpec(b, a === "lead");
      if (role) editGlobalConfig((stored) => (stored[role] = b));
      else editWorkers(a, b);
      const now = loadConfig(path);
      if (role && now[role] !== b) say("This project's kanmuru.config.json sets that role, so it still wins here.");
      return say(roleList(now));
    }
    case "profile": {
      const all = profiles();
      if (!a) {
        const rows = Object.entries(all).map(([name, p]) => `${name.padEnd(12)}${p.about ?? ""}`);
        return say(rows.length ? rows.join("\n") : "No profiles yet. Add one as ~/.kanmuru/profiles/<name>.json");
      }
      if (!Object.hasOwn(all, a)) throw new Error(`No profile "${a}". Yours: ${Object.keys(all).join(", ") || "none"}`);
      const profile = all[a];
      if (typeof profile.planner === "string") checkSpec(profile.planner, true);
      for (const spec of [profile.reviewer, profile.escalation, profile.fallback, profile.workers].flat()) {
        if (typeof spec === "string") checkSpec(spec);
      }
      editGlobalConfig((stored) => {
        for (const key of PROFILE_KEYS) if (profile[key] !== undefined) stored[key] = profile[key];
        // A profile names its own models, so nothing is swapped behind it.
        stored.freeOnly = false;
      });
      say(`Profile: ${a}`);
      return say(roleList(loadConfig(path)));
    }
    case "effort": {
      if (!a) return say(roleList(loadConfig(path)));
      const roles = EFFORT_ROLES.filter((role) => a === "all" || role === a);
      if (!roles.length || !b || (b !== "default" && !EFFORTS.includes(b))) {
        throw new Error(`Use: kanmuru effort ${EFFORT_ROLES.join("|")}|all ${EFFORTS.join("|")}|default`);
      }
      editGlobalConfig((stored) => {
        const effort = { ...(stored.effort as Config["effort"]) };
        for (const role of roles) {
          if (b === "default") delete effort[role];
          else effort[role] = b;
        }
        stored.effort = effort;
      });
      const now = loadConfig(path);
      const wanted = b === "default" ? undefined : b;
      if (roles.some((role) => now.effort[role] !== wanted)) say("This project's kanmuru.config.json sets that effort, so it still wins here.");
      return say(roleList(now));
    }
    case "shell": {
      if (!a || !["ask", "allow", "dangerous", "deny"].includes(a)) {
        throw new Error('Use: kanmuru shell <ask|allow|dangerous|deny>');
      }
      editGlobalConfig((stored) => (stored.shell = a));
      return say(`Workers may ${a === "ask" ? "ask before running" : a === "allow" ? "run without asking" : a === "dangerous" ? "run read-only commands, and ask about everything else" : "not run"} shell commands.`);
    }
    case "bypass": {
      if (a !== "on" && a !== "off") throw new Error("Use: kanmuru bypass <on|off>");
      editGlobalConfig((stored) => (stored.bypass = a === "on"));
      return say(a === "on" ? "Bypass on: tools run without asking. Secrets stay closed and pushing is still asked." : "Bypass off: commands and anything outside your folder are asked.");
    }
    case "init": {
      const made = initProject(await project(path));
      return say(made.length ? `Made:\n${made.map((f) => `  ${f}`).join("\n")}\nStart with .kanmuru/KANMURU.md.` : "The .kanmuru folder is already set up.");
    }
    case "skill": {
      const config = loadConfig(path);
      if (a === "list") {
        const rows = allSkills(path, config.skills.dirs).map((s) => {
          const hidden = config.skills.hidden.includes(s.name) ? " (hidden)" : "";
          return `${s.name}${hidden}: ${s.description}`;
        });
        return say(rows.join("\n") || "No skills found.");
      }
      const role = values.for as "lead" | "workers" | "reviewer";
      if (!["hide", "show", "pin", "unpin"].includes(a) || !b || !["lead", "workers", "reviewer"].includes(role)) {
        throw new Error("Use: kanmuru skill list | hide <name> | show <name> | pin <name> | unpin <name>");
      }
      // Fails now, not halfway through a run, if the name is wrong.
      const size = a === "pin" ? Math.ceil(readSkill(b, path, config.skills.dirs).length / 4) : 0;
      const key = a === "hide" || a === "show" ? "hidden" : role;
      editGlobalConfig((stored) => {
        const skills = { ...DEFAULTS.skills, ...(stored.skills as object) } as Config["skills"];
        const rest = skills[key].filter((name) => name !== b);
        stored.skills = { ...skills, [key]: a === "hide" || a === "pin" ? [...rest, b] : rest };
      });
      if (a === "pin") return say(`Pinned "${b}" for ${role}: about ${size} tokens on every new task.`);
      return say(`Done: ${a} "${b}".`);
    }
    case "mcp": {
      if (a === "add" && b && (c || rest.length)) {
        const server: McpServer = rest.length ? { command: rest } : { url: c };
        if ("url" in server && !/^https?:\/\//i.test(server.url)) throw new Error(`"${server.url}" is not a web address. For a program, use: mcp add ${b} -- <command...>`);
        editGlobalConfig((stored) => (stored.mcp = { ...(stored.mcp as object), [b]: server }));
        say(`The lead and workers can now use "${b}". Each server adds tokens to every call.`);
        if ("url" in server && (await needsSignIn(server.url))) say(`It wants a sign-in: mcp login ${b}`);
        return;
      }
      if (a === "login" && b) {
        const config = loadConfig(path);
        const server = config.mcp[b];
        if (!server || !("url" in server)) throw new Error(`"${b}" is not a server with a web address. See: config`);
        say(`Signing in to ${b}. Your browser opens: approve it there.`);
        if (!(await opencodeLogin(config, b, say))) throw new Error(`The sign-in did not finish. Check that ${server.url} is running, then try again.`);
        return say(`Signed in. OpenCode models can use ${b} now.`);
      }
      if (a === "remove" && b) {
        editGlobalConfig((stored) => delete (stored.mcp as Record<string, unknown> | undefined)?.[b]);
        return say(`Removed "${b}".`);
      }
      throw new Error("Use: kanmuru mcp add <name> <url>, or kanmuru mcp add <name> -- <command...>");
    }
    case "free": {
      const config = loadConfig(path);
      if (a === "on") {
        editGlobalConfig((stored) => {
          stored.freeOnly = true;
          if (!stored.freeFallback) stored.freeFallback = DEFAULTS.freeFallback;
        });
        return say(`Free models only: ON. Fallback: ${DEFAULTS.freeFallback}`);
      }
      if (a === "off") {
        editGlobalConfig((stored) => {
          stored.freeOnly = false;
        });
        return say("Free models only: OFF. Any provider may be used.");
      }
      if (a === "fallback" && b) {
        const [adapter] = splitSpec(b);
        if (adapter !== "claude" && adapter !== "opencode" && adapter !== "antigravity" && adapter !== "gemini") throw new Error(`No adapter for "${adapter}". Use claude, opencode, antigravity or gemini.`);
        editGlobalConfig((stored) => {
          stored.freeFallback = b;
        });
        return say(`Free fallback set to: ${b}`);
      }
      if (a === "fallback" && !b) {
        throw new Error("Say which model: kanmuru free fallback <adapter:model>");
      }
      // No args: show status
      const on = config.freeOnly === true;
      say(`Free models only: ${on ? "ON" : "OFF"}`);
      say(`Fallback: ${config.freeFallback ?? "none set"}`);
      return;
    }
    case "antigravity": {
      if (a === "login" && b) {
        const config = loadConfig(path);
        if (!(await antigravityLogin(config, b, say))) throw new Error(`The sign-in did not finish. Try again.`);
        return say(`Signed in. OpenCode models can use Antigravity servers now.`);
      }
      // No args: show status
      say(`Antigravity path: ${config.antigravityPath ?? "agy"}`);
      return;
    }
    case "gemini": {
      if (a === "login" && b) {
        const config = loadConfig(path);
        if (!(await geminiLogin(config, b, say))) throw new Error(`The sign-in did not finish. Try again.`);
        return say(`Signed in. Gemini models can use servers now.`);
      }
      // No args: show status
      say(`Gemini path: ${config.geminiPath ?? "gemini"}`);
      return;
    }
    case "groq": {
      if (a === "login" && b) {
        return say(`Groq uses API keys - set GROQ_API_KEY env var or run: groq login`);
      }
      say(`Groq path: ${config.groqPath ?? "groq"}`);
      return;
    }
    case "openrouter": {
      if (a === "login" && b) {
        const config = loadConfig(path);
        if (!(await openRouterLogin(config, b, say))) throw new Error(`The sign-in did not finish. Try again.`);
        return say(`Signed in. OpenRouter models can use servers now.`);
      }
      say(`OpenRouter path: ${config.openrouterPath ?? "openrouter"}`);
      return;
    }
    default:
      throw new Error(`Unknown command "${command}".\n\n${HELP}`);
  }
}

// The session imports this file too, which must not start a second command.
if (import.meta.main) {
  main(process.argv.slice(2)).catch((error: Error) => {
    console.error(clean(error.message));
    process.exitCode = 1;
  });
}
