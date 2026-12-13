import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { attributionIn, cleanTitle } from "./attribution.ts";
import { splitSpec, type Config } from "./config.ts";
import * as git from "./git.ts";
import { runProcess } from "./proc.ts";
import { readIssues, wantsIssues } from "./github.ts";
import * as prompts from "./prompts.ts";
import { notes } from "./project.ts";
import { availableSkills, installSkills, pinnedText, skillFile, skillList, skillMenu, type Skill } from "./skills.ts";
import { newRunId, runDir, saveState, takeAnswer, logCall } from "./store.ts";
import { addUsage, noUsage, totalTokens, WRONG_FOLDER, type Adapter, type AgentResult, type Message, type Role, type RunState, type Task } from "./types.ts";

export interface Deps {
  config: Config;
  adapters: Record<string, Adapter>;
  log?: (line: string) => void;
  /** Set when the user asks to stop. */
  stopped?: () => string | undefined;
  /** A model started on something. Call the returned function when it stops. */
  busy?: (who: { role: Role; model: string; task?: number }) => () => void;
}

export const integrationDir = (id: string) => join(runDir(id), "integration");
export const taskDir = (id: string, task: number) => join(runDir(id), `task-${task}`);
const taskBranch = (id: string, task: number) => `kanmuru-task/${id}/${task}`;

/** Files that change what runs on this computer, or what a later agent is told. */
const PROTECTED =
  /(^|\/)(\.claude|\.kanmuru|\.opencode|\.github|\.husky)\/|(^|\/)(package\.json|opencode\.jsonc?|\.mcp\.json|kanmuru\.config\.json|CLAUDE(\.local)?\.md|AGENTS\.md|\.env[^/]*)$/i;
/** Windows treats \ like /, ignores case, and drops dots and spaces at the end of a name. */
export function isProtected(path: string): boolean {
  const plain = path
    .replaceAll("\\", "/")
    .split("/")
    .map((part) => part.replace(/[. ]+$/, ""))
    .join("/");
  return PROTECTED.test(plain) && !/\.env\.example$/i.test(plain);
}

/** Agent config can be gitignored, so look for it separately. */
const HIDDEN_PATHS = [".claude", ".kanmuru", ".opencode", "opencode.json", "opencode.jsonc", ".mcp.json", "CLAUDE.local.md"];

const tail = (text: string, lines = 40) => text.trimEnd().split("\n").slice(-lines).join("\n").slice(-4000);

/** Copy a directory tree, skipping .git and node_modules. */
function copyDir(src: string, dest: string): void {
  mkdirSync(dest, { recursive: true });
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === "node_modules") continue;
    const from = join(src, entry.name);
    const to = join(dest, entry.name);
    if (entry.isDirectory()) copyDir(from, to);
    else copyFileSync(from, to);
  }
}

/** Read every file under `dir`, returning relative path -> content. Skips .git and node_modules. */
function readTree(dir: string): Record<string, string> {
  const tree: Record<string, string> = {};
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === "node_modules") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      const sub = readTree(full);
      for (const [name, content] of Object.entries(sub)) tree[join(entry.name, name)] = content;
    } else {
      try {
        tree[entry.name] = readFileSync(full, "utf8");
      } catch {
        // Binary or unreadable file: skip.
      }
    }
  }
  return tree;
}

/** Hash of a file tree, for snapshot comparison. */
function treeHash(tree: Record<string, string>): string {
  const lines = Object.keys(tree).sort().map((name) => `${name}\0${createHash("sha1").update(tree[name]).digest("hex")}`);
  return createHash("sha1").update(lines.join("\n")).digest("hex");
}

/** Compare a saved tree with the current contents of `dir`. Returns changed file paths. */
function changedFiles(startTree: Record<string, string>, dir: string): string[] {
  const current = readTree(dir);
  const changed: string[] = [];
  const seen = new Set<string>();
  for (const name of Object.keys(startTree)) {
    seen.add(name);
    if (!(name in current) || current[name] !== startTree[name]) changed.push(name);
  }
  for (const name of Object.keys(current)) {
    if (!seen.has(name)) changed.push(name);
  }
  return changed.sort();
}

/** A unified diff between old and new content of one file. */
function diffFile(name: string, oldContent: string, newContent: string): string {
  const oldLines = oldContent ? oldContent.split("\n") : [];
  const newLines = newContent ? newContent.split("\n") : [];
  const out: string[] = [`--- a/${name}`, `+++ b/${name}`];
  // Simple line-by-line diff: mark removed and added lines.
  let i = 0;
  let j = 0;
  let hunkStartOld = 1;
  let hunkStartNew = 1;
  let hunkOldCount = 0;
  let hunkNewCount = 0;
  const hunkLines: string[] = [];
  const flush = () => {
    if (hunkOldCount + hunkNewCount > 0) {
      out.unshift(`@@ -${hunkStartOld},${hunkOldCount} +${hunkStartNew},${hunkNewCount} @@`);
      out.push(...hunkLines);
    }
    hunkLines.length = 0;
    hunkOldCount = 0;
    hunkNewCount = 0;
    hunkStartOld = i + 1;
    hunkStartNew = j + 1;
  };
  while (i < oldLines.length || j < newLines.length) {
    if (i < oldLines.length && j < newLines.length && oldLines[i] === newLines[j]) {
      if (hunkOldCount + hunkNewCount > 0) flush();
      hunkLines.push(` ${oldLines[i]}`);
      i++;
      j++;
      hunkStartOld = i;
      hunkStartNew = j;
    } else {
      if (hunkOldCount + hunkNewCount === 0) {
        hunkStartOld = i + 1;
        hunkStartNew = j + 1;
      }
      if (i < oldLines.length && (j >= newLines.length || oldLines[i] !== newLines[j])) {
        hunkLines.push(`-${oldLines[i]}`);
        hunkOldCount++;
        i++;
      }
      if (j < newLines.length && (i >= oldLines.length || oldLines[i - (hunkOldCount > 0 ? hunkOldCount : 0)] !== newLines[j])) {
        hunkLines.push(`+${newLines[j]}`);
        hunkNewCount++;
        j++;
      }
    }
  }
  flush();
  return out.join("\n");
}

/** Build a unified diff from a start tree and a directory. */
function treeDiff(startTree: Record<string, string>, dir: string): string {
  const current = readTree(dir);
  const parts: string[] = [];
  const allNames = new Set([...Object.keys(startTree), ...Object.keys(current)]);
  for (const name of [...allNames].sort()) {
    const oldContent = startTree[name] ?? "";
    const newContent = current[name] ?? "";
    if (oldContent === newContent) continue;
    if (!(name in startTree)) parts.push(diffFile(name, "", newContent));
    else if (!(name in current)) parts.push(diffFile(name, oldContent, ""));
    else parts.push(diffFile(name, oldContent, newContent));
  }
  return parts.join("\n\n");
}

export async function createRun(repo: string, goal: string): Promise<RunState> {
  const id = newRunId();
  const ok = await git.isGit(repo);
  let base = "";
  let branch = "";
  if (ok) {
    base = await git.head(repo);
    branch = `kanmuru/${id}`;
    await git.addWorktree(repo, integrationDir(id), branch, base);
  } else {
    // Not a git repo: copy the files into the integration folder instead.
    copyDir(repo, integrationDir(id));
  }
  const state: RunState = { id, goal, repo, base, branch, status: "planning", tasks: [], calls: [], log: [], isGit: ok };
  saveState(state);
  return state;
}

export async function execute(state: RunState, deps: Deps): Promise<RunState> {
  await new Run(state, deps).go();
  return state;
}

/** Why a finished piece of work was not accepted. */
type Outcome = { redo: string } | { ask: string } | undefined;

class Run {
  state: RunState;
  config: Config;
  deps: Deps;
  started = Date.now();
  /** Limits count only the calls made by this invocation, so `resume` works. */
  firstCall: number;
  failedInRow = 0;
  workerTurn = 0;
  merging: Promise<unknown> = Promise.resolve();
  /** Your checkout as it was when this invocation started. */
  checkout = "";
  breach?: string;
  skills: Skill[];
  noted = new Set<string>();

  constructor(state: RunState, deps: Deps) {
    this.state = state;
    this.deps = deps;
    this.config = deps.config;
    this.skills = availableSkills(state.repo, deps.config.skills);
    this.firstCall = state.calls.length;
    for (const task of state.tasks) if (task.status === "working") task.status = "queued";
  }

  log(line: string): void {
    this.state.log.push(`${new Date().toISOString().slice(11, 19)} ${line}`);
    this.deps.log?.(line);
    saveState(this.state);
  }

  limitReached(): string | undefined {
    const { limits } = this.config;
    const used = this.state.calls.slice(this.firstCall).reduce((sum, c) => addUsage(sum, c.usage), noUsage());
    if (Date.now() - this.started > limits.minutes * 60_000) return `the ${limits.minutes} minute limit`;
    if (used.costUsd >= limits.usdPerRun) return `the $${limits.usdPerRun} spend limit`;
    if (totalTokens(used) >= limits.tokensPerRun) return `the ${limits.tokensPerRun} token limit`;
    if (this.breach) return this.breach;
    if (this.deps.stopped?.()) return this.deps.stopped();
    if (this.failedInRow >= limits.failedInRow) return `${this.failedInRow} tasks failed in a row`;
    return undefined;
  }

  async call(role: Role, spec: string, prompt: string, cwd: string, sessionId?: string, task?: number): Promise<AgentResult> {
    const started = Date.now();
    let result: AgentResult;
    const free = this.deps.busy?.({ role, model: spec, task });
    try {
      const [name, model] = splitSpec(spec);
      const adapter = this.deps.adapters[name];
      if (!adapter) throw new Error(`There is no "${name}" adapter.`);
      const effort = this.effortFor(role, spec, task);
      result = await adapter.run({ role, prompt, cwd, model, sessionId, effort, timeoutMs: this.config.limits.callMinutes * 60_000 });
    } catch (error) {
      result = { ok: false, text: "", usage: noUsage(), error: (error as Error).message };
    }
    free?.();
    const seconds = Math.round((Date.now() - started) / 1000);
    if (result.error?.startsWith(WRONG_FOLDER)) this.breach = result.error;
    if (!this.breach && (await this.snapshot()) !== this.checkout) {
      this.breach = `your checkout at ${this.state.repo} changed during the run. Check it with git status`;
    }
    if (this.breach) result = { ...result, ok: false, error: this.breach };
    const made = { task, role, model: spec, usage: result.usage, ok: result.ok, seconds };
    this.state.calls.push(made);
    logCall(this.state, made);
    saveState(this.state);
    if (result.note && !this.noted.has(result.note)) {
      this.noted.add(result.note);
      this.log(result.note);
    }
    return result;
  }

  effortFor(role: Role, spec: string, task?: number): string | undefined {
    const { effort, workers, fallback } = this.config;
    if (role === "plan") return effort.lead;
    if (role !== "work") return effort.reviewer;
    if (task !== undefined && this.byId(task)?.escalated) return effort.escalation;
    if (spec === fallback && !workers.includes(spec)) return effort.fallback;
    return effort.workers;
  }

  async go(): Promise<void> {
    try {
      this.checkout = await this.snapshot();
      await this.plan();
      this.state.status = "running";
      this.state.stopReason = undefined;
      await this.schedule();
      const status = String(this.state.status);
      if (!this.state.isGit && status === "finished") {
        // Not a git repo: copy the integration folder back to the original project folder.
        copyDir(integrationDir(this.state.id), this.state.repo);
      }
    } catch (error) {
      this.state.status = "stopped";
      this.state.stopReason = (error as Error).message;
      this.log(`stopped: ${this.state.stopReason}`);
    }
    saveState(this.state);
  }

  /** Everything a role is told every time: .kanmuru notes, then pinned skills. */
  pinned(role: "lead" | "workers" | "reviewer"): string {
    const { skills } = this.config;
    return notes(this.state.repo, role) + pinnedText(skills[role], this.state.repo, skills.dirs);
  }

  /** Runs the setup command once per worktree, such as installing dependencies. */
  async setUp(dir: string): Promise<string | undefined> {
    const done = `${dir}.ready`;
    if (!this.config.setup || existsSync(done)) return undefined;
    const result = await this.shell(this.config.setup, dir);
    if (result.code !== 0 || result.timedOut) return `Setup failed:\n${tail(`${result.stdout}\n${result.stderr}`)}`;
    writeFileSync(done, "");
    return undefined;
  }

  /** Changed and new files in your checkout, with a fingerprint of their contents. */
  async snapshot(): Promise<string> {
    const { repo, isGit } = this.state;
    if (!isGit) return treeHash(readTree(repo));
    const status = await git.git(repo, "status", "--porcelain", "--untracked-files=all");
    const diff = await git.git(repo, "diff", "HEAD");
    return `${status}\n${createHash("sha1").update(diff).digest("hex")}`;
  }

  async plan(): Promise<void> {
    if (this.state.tasks.length || this.state.answer) return;
    const { limits, planner, test } = this.config;
    let facts = "";
    if (wantsIssues(this.state.goal)) {
      this.log("reading your open GitHub issues");
      facts = await readIssues(this.state.repo, this.state.goal);
    }
    this.log(`planning with ${planner}`);
    installSkills(this.skills, integrationDir(this.state.id));
    let prompt = prompts.planPrompt(this.state.goal, limits.tasks, test, skillList(this.skills), facts) + this.pinned("lead");
    let sessionId: string | undefined;
    for (let attempt = 0; ; attempt++) {
      const result = await this.call("plan", planner, prompt, integrationDir(this.state.id), sessionId);
      if (!result.ok) throw new Error(`Planning failed: ${result.error}`);
      this.state.answer = prompts.parseAnswer(result.text);
      if (this.state.answer) return;
      try {
        this.state.tasks = prompts.parsePlan(result.text, limits.tasks).map((t) => ({
          ...t,
          status: "queued",
          model: this.config.workers[this.workerTurn++ % this.config.workers.length],
          attempts: 0,
          escalated: false,
          sent: 0,
          inbox: [],
        }));
        break;
      } catch (error) {
        if (attempt > 0) throw error;
        sessionId = result.sessionId;
        prompt = `That could not be read: ${(error as Error).message} Reply with the JSON list only.`;
      }
    }
    for (const t of this.state.tasks) this.log(`planned ${t.id}: ${t.title}`);
  }

  async schedule(): Promise<void> {
    const active = new Map<number, Promise<void>>();
    for (;;) {
      this.takeAnswers();
      const stop = this.limitReached();
      if (!stop) {
        for (const task of this.ready()) {
          if (active.size >= this.config.limits.parallel) break;
          task.status = "working";
          const work = this.runTask(task)
            .catch((error: Error) => this.fail(task, `Kanmuru error: ${error.message}`))
            .finally(() => active.delete(task.id));
          active.set(task.id, work);
        }
      }
      if (active.size === 0) {
        this.state.status = stop ? "stopped" : "finished";
        this.state.stopReason = stop;
        return;
      }
      await Promise.race(active.values());
    }
  }

  byId(id: number): Task | undefined {
    return this.state.tasks.find((t) => t.id === id);
  }

  ready(): Task[] {
    return this.state.tasks.filter((t) => t.status === "queued" && t.dependsOn.every((d) => this.byId(d)?.status === "done"));
  }

  takeAnswers(): void {
    for (const task of this.state.tasks) {
      if (task.status !== "waiting" && task.status !== "failed") continue;
      const answer = takeAnswer(this.state.id, task.id);
      if (answer === undefined) continue;
      if (/^\s*allow\b/i.test(answer)) {
        task.allowProtected = true;
        task.allowShell = true;
      }
      task.status = "queued";
      task.attempts = 0;
      task.question = undefined;
      task.inbox.push({ from: "the user", text: answer });
      this.failedInRow = 0;
      this.log(`task ${task.id}: got your answer`);
    }
  }

  fail(task: Task, reason: string): void {
    task.status = "failed";
    task.question = reason;
    this.failedInRow++;
    this.log(`task ${task.id} failed: ${reason.split("\n")[0]}`);
  }

  ask(task: Task, question: string): void {
    task.status = "waiting";
    task.question = question;
    this.log(`task ${task.id} is waiting for you: ${question.split("\n")[0]}`);
  }

  drain(task: Task): Message[] {
    const messages = task.inbox;
    task.inbox = [];
    return messages;
  }

  deliver(from: Task, messages: prompts.Reply["messages"]): void {
    for (const message of messages) {
      if (from.sent >= this.config.limits.messages) return this.log(`task ${from.id}: message limit reached`);
      const to = this.byId(message.to);
      if (!to || to.id === from.id || to.status === "done") {
        this.log(`task ${from.id}: message to task ${message.to} could not be delivered`);
        continue;
      }
      from.sent++;
      to.inbox.push({ from: `task ${from.id}`, text: prompts.clampWords(message.text) });
      this.log(`task ${from.id} -> task ${to.id}: ${prompts.clampWords(message.text, 20)}`);
    }
  }

  shell(command: string, cwd: string) {
    return runProcess(command, [], { cwd, shell: true, timeoutMs: this.config.limits.callMinutes * 60_000, env: git.noPushEnv() });
  }

  async runTest(cwd: string): Promise<string | undefined> {
    if (!this.config.test) return undefined;
    const result = await this.shell(this.config.test, cwd);
    if (result.code === 0 && !result.timedOut) return undefined;
    return `The tests failed${result.timedOut ? " (timed out)" : ""}:\n${tail(`${result.stdout}\n${result.stderr}`)}`;
  }

  async changes(task: Task, dir: string): Promise<string[]> {
    if (!this.state.isGit) {
      const startTreePath = join(dir, ".kanmuru-start.json");
      const startTree = existsSync(startTreePath) ? JSON.parse(readFileSync(startTreePath, "utf8") as string) : {};
      return changedFiles(startTree, dir);
    }
    const changed = await git.stagedChanges(dir, task.startRef!);
    const hidden = await git.git(dir, "ls-files", "--others", "--ignored", "--exclude-standard", "--", ...HIDDEN_PATHS.map((path) => `:(icase)${path}`));
    return [...changed, ...(hidden ? hidden.split("\n") : [])];
  }

  async runTask(task: Task): Promise<void> {
    const { config, state } = this;
    const dir = taskDir(state.id, task.id);
    if (!existsSync(dir)) {
      if (state.isGit) {
        task.startRef = await git.head(integrationDir(state.id));
        await git.addWorktree(state.repo, dir, taskBranch(state.id, task.id), task.startRef);
      } else {
        copyDir(integrationDir(state.id), dir);
        task.startRef = treeHash(readTree(dir));
        writeFileSync(join(dir, ".kanmuru-start.json"), JSON.stringify(readTree(dir), null, 2));
      }
    }
    const unready = await this.setUp(dir);
    if (unready) return this.fail(task, unready);
    installSkills(this.skills, dir);
    this.log(`task ${task.id} on ${task.model}: ${task.title}`);
    const first = () => prompts.workPrompt(task, state.tasks, this.drain(task), config.shell) + skillMenu(this.skills, task.skills) + this.pinned("workers");
    let prompt = task.sessionId ? prompts.followUp("Continue the task.", this.drain(task)) : first();
    let followUps = 0;
    const tried = new Set([task.model]);

    for (;;) {
      if (this.limitReached()) {
        task.status = "queued";
        return;
      }
      // Run shell commands the user already allowed on an earlier turn.
      if (task.shellPending?.length) {
        if (!task.allowShell) {
          // The user declined. Drop the request and tell the worker to continue.
          task.shellPending = [];
          prompt = prompts.followUp(`Shell access was declined. Continue without it.`, this.drain(task));
          continue;
        }
        const outputs: string[] = [];
        for (const cmd of task.shellPending) {
          const result = await this.shell(cmd, dir);
          outputs.push(`$ ${cmd}\n${result.stdout}${result.stderr ? "\nSTDERR:\n" + result.stderr : ""}${result.timedOut ? " (timed out)" : ""}`);
        }
        task.shellPending = [];
        prompt = prompts.followUp(`Shell output:\n${outputs.join("\n\n")}\nContinue the task.`, this.drain(task));
        continue;
      }
      const result = await this.call("work", task.model, prompt, dir, task.sessionId, task.id);
      if (this.breach) return this.ask(task, `Stopped: ${this.breach}.`);
      // A call you interrupted says nothing about the task or the model.
      if (this.deps.stopped?.()) {
        task.status = "queued";
        return;
      }
      if (!result.ok) {
        // A provider problem is not the task's fault: move to another model.
        this.log(`task ${task.id}: ${task.model} could not run: ${result.error?.split("\n")[0]}`);
        const next = [...config.workers, config.fallback].find((m) => !tried.has(m));
        if (!next || task.escalated) return this.fail(task, `No model could run it. Last error: ${result.error}`);
        tried.add(next);
        task.model = next;
        task.sessionId = undefined;
        prompt = first();
        continue;
      }
      task.sessionId = result.sessionId;
      const reply = prompts.parseReply(result.text);
      if (reply.note) task.note = reply.note;
      this.deliver(task, reply.messages);

      // Shell access: the worker asked to run commands.
      if (reply.shell.length) {
        if (config.shell === "deny") {
          prompt = prompts.followUp(`Shell access is disabled. Your SHELL: requests were not run. Continue without them.`, this.drain(task));
          continue;
        }
        if (config.shell === "ask" && !task.allowShell) {
          task.shellPending = [...reply.shell];
          return this.ask(task, `The worker wants to run:\n${reply.shell.join("\n")}\nAnswer "allow" to let it run, or anything else to decline.`);
        }
        // Mode "allow", or the user said "allow": run the commands.
        const outputs: string[] = [];
        for (const cmd of reply.shell) {
          const result = await this.shell(cmd, dir);
          outputs.push(`$ ${cmd}\n${result.stdout}${result.stderr ? "\nSTDERR:\n" + result.stderr : ""}${result.timedOut ? " (timed out)" : ""}`);
        }
        prompt = prompts.followUp(`Shell output:\n${outputs.join("\n\n")}\nContinue the task.`, this.drain(task));
        continue;
      }

      const changed = await this.changes(task, dir);
      const risky = changed.filter(isProtected);
      if (risky.length && !task.allowProtected) {
        return this.ask(task, `It changed protected files: ${risky.join(", ")}. Check them in ${dir}, then answer "allow".`);
      }
      if (reply.ask && task.sent < config.limits.messages) {
        task.sent++;
        this.log(`task ${task.id} asks the lead: ${prompts.clampWords(reply.ask, 20)}`);
        const advice = await this.call("advise", config.reviewer, prompts.advisePrompt(state.goal, task, reply.ask), dir, undefined, task.id);
        if (!advice.ok) return this.ask(task, reply.ask);
        const parsed = prompts.parseAdvice(advice.text);
        if ("needsUser" in parsed) return this.ask(task, parsed.needsUser);
        prompt = prompts.followUp(`The lead says: ${parsed.answer}\nFinish the task.`, this.drain(task));
        continue;
      }
      if (task.inbox.length && followUps < config.limits.messages) {
        followUps++;
        prompt = prompts.followUp("New messages arrived. Change your work only if they matter.", this.drain(task));
        continue;
      }

      const outcome: Outcome = changed.length === 0 ? { redo: "You changed no files. If the task cannot be done, reply ASK: and say what is missing." } : await this.accept(task, dir);
      if (outcome && this.deps.stopped?.()) {
        task.status = "queued";
        return;
      }
      if (!outcome) {
        task.status = "done";
        this.failedInRow = 0;
        return this.log(`task ${task.id} done`);
      }
      if ("ask" in outcome) return this.ask(task, outcome.ask);
      this.log(`task ${task.id} not accepted: ${outcome.redo.split("\n")[0]}`);
      task.attempts++;
      if (task.attempts < config.limits.attempts) {
        prompt = prompts.followUp(`${outcome.redo}\nFix it.`, this.drain(task));
      } else if (!task.escalated) {
        task.escalated = true;
        task.attempts = 0;
        task.model = config.escalation;
        task.sessionId = undefined;
        this.log(`task ${task.id} moves up to ${task.model}`);
        prompt = `${first()}\n\nAn earlier model tried and failed. Its changes are in this folder. The problem:\n${outcome.redo}`;
      } else {
        return this.fail(task, `It failed after moving up. ${outcome.redo.slice(0, 800)}`);
      }
    }
  }

  /** Test, review, merge. Plain code runs the first and last step. */
  async accept(task: Task, dir: string): Promise<Outcome> {
    if (!this.state.isGit) {
      const broken = await this.runTest(dir);
      if (broken) return { redo: broken };
      const startTreePath = join(dir, ".kanmuru-start.json");
      const startTree = existsSync(startTreePath) ? (JSON.parse(readFileSync(startTreePath, "utf8") as string) as Record<string, string>) : {};
      const diff = treeDiff(startTree, dir);
      const credit = attributionIn(diff);
      if (credit) return { redo: `Remove this line that credits a model: ${credit}` };
      const followed = task.skills.filter((name) => this.skills.some((s) => s.name === name));
      const guides = followed.length ? `\n\nThe worker was told to follow these. Open one if you need it to judge: ${followed.map(skillFile).join(", ")}` : "";
      const prompt = prompts.reviewPrompt(task, diff, Boolean(this.config.test)) + guides + this.pinned("reviewer");
      const review = await this.call("review", this.config.reviewer, prompt, dir, undefined, task.id);
      if (!review.ok) return { ask: `The review could not run: ${review.error}. Answer anything to try again.` };
      const verdict = prompts.parseVerdict(review.text);
      if (!verdict.approved) return { redo: `The reviewer rejected it: ${verdict.notes}` };
      const merged = this.merging.then(() => this.merge(task, dir));
      this.merging = merged.catch(() => {});
      return merged;
    }
    try {
      await git.commitStaged(dir, cleanTitle(task.title));
    } catch (error) {
      return { redo: `The commit was refused: ${tail((error as Error).message)}` };
    }
    const broken = await this.runTest(dir);
    if (broken) return { redo: broken };

    const diff = await git.diffFrom(dir, task.startRef!);
    const credit = attributionIn(diff);
    if (credit) return { redo: `Remove this line that credits a model: ${credit}` };
    const followed = task.skills.filter((name) => this.skills.some((s) => s.name === name));
    const guides = followed.length ? `\n\nThe worker was told to follow these. Open one if you need it to judge: ${followed.map(skillFile).join(", ")}` : "";
    const prompt = prompts.reviewPrompt(task, diff, Boolean(this.config.test)) + guides + this.pinned("reviewer");
    const review = await this.call("review", this.config.reviewer, prompt, dir, undefined, task.id);
    if (!review.ok) return { ask: `The review could not run: ${review.error}. Answer anything to try again.` };
    const verdict = prompts.parseVerdict(review.text);
    if (!verdict.approved) return { redo: `The reviewer rejected it: ${verdict.notes}` };

    // One merge at a time: they all go into the same folder.
    const merged = this.merging.then(() => this.merge(task, dir));
    this.merging = merged.catch(() => {});
    return merged;
  }

  async merge(task: Task, dir: string): Promise<Outcome> {
    const integration = integrationDir(this.state.id);
    if (!this.state.isGit) {
      // Non-git mode: copy this task's changed files into the integration folder,
      // then test there. Back up first so we can restore if tests fail.
      const backup = join(runDir(this.state.id), "merge-backup");
      if (existsSync(backup)) await this.removeDir(backup);
      if (existsSync(integration)) copyDir(integration, backup);
      this.applyTreeChanges(dir, integration);
      const broken = (await this.setUp(integration)) ?? (await this.runTest(integration));
      if (broken) {
        // Restore integration from backup.
        if (existsSync(integration)) await this.removeDir(integration);
        if (existsSync(backup)) copyDir(backup, integration);
        return { redo: `Together with another task's work: ${broken}` };
      }
      return undefined;
    }
    const before = await git.head(integration);
    const ok = await git.squashMerge(integration, taskBranch(this.state.id, task.id), cleanTitle(task.title));
    let problem = ok ? undefined : "Another task changed the same lines first.";
    if (ok) {
      // Two tasks can pass alone and still break each other.
      const broken = (await this.setUp(integration)) ?? (await this.runTest(integration));
      if (broken) {
        await git.git(integration, "reset", "--hard", before);
        problem = `Together with another task's work: ${broken}`;
      }
    }
    if (!problem) return undefined;
    const old = await git.diffFrom(dir, task.startRef!);
    await git.git(dir, "reset", "--hard", before);
    task.startRef = before;
    return { redo: `${problem}\nThis folder now has the newest code without your change. Make your change again:\n${old.slice(0, 8000)}` };
  }

  /** Copy every changed/new file from `fromDir` into `toDir`, deleting files that were removed. */
  applyTreeChanges(fromDir: string, toDir: string): void {
    const startTreePath = join(fromDir, ".kanmuru-start.json");
    const startTree = existsSync(startTreePath) ? (JSON.parse(readFileSync(startTreePath, "utf8") as string) as Record<string, string>) : {};
    const current = readTree(fromDir);
    for (const [name, content] of Object.entries(current)) {
      if (name === ".kanmuru-start.json") continue;
      if (name in startTree && startTree[name] === content) continue;
      const target = join(toDir, name);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
    for (const name of Object.keys(startTree)) {
      if (name === ".kanmuru-start.json") continue;
      if (!(name in current)) {
        const target = join(toDir, name);
        if (existsSync(target)) {
          try { unlinkSync(target); } catch {}
        }
      }
    }
  }

  /** Remove a directory tree. */
  async removeDir(path: string): Promise<void> {
    if (!existsSync(path)) return;
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const full = join(path, entry.name);
      if (entry.isDirectory()) await this.removeDir(full);
      else unlinkSync(full);
    }
    try { rmdirSync(path); } catch {}
  }
}
