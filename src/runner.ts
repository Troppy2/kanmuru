import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { attributionIn, cleanTitle } from "./attribution.ts";
import { splitSpec, isReadOnly, type Config } from "./config.ts";
import type { Feed } from "./feed.ts";
import * as git from "./git.ts";
import { partCommands, testParts, TOUCHED, touched } from "./parts.ts";
import { Jobs } from "./jobs.ts";
import { runProcess } from "./proc.ts";
import { readIssues, wantsIssues } from "./github.ts";
import * as prompts from "./prompts.ts";
import { notes } from "./project.ts";
import { copyRef, grantReads, parseReads } from "./refs.ts";
import * as shadow from "./shadow.ts";
import { availableSkills, installSkills, pinnedText, skillFile, skillList, skillMenu, type Skill } from "./skills.ts";
import { newRunId, runDir, saveState, takeAnswer, logCall } from "./store.ts";
import { addUsage, noUsage, totalTokens, WRONG_FOLDER, type Adapter, type AgentEvent, type AgentResult, type Message, type Permit, type Role, type RunState, type Task, type ToolCall } from "./types.ts";

export interface Deps {
  config: Config;
  adapters: Record<string, Adapter>;
  log?: (line: string) => void;
  /** Set when the user asks to stop. */
  stopped?: () => string | undefined;
  /** Aborting it ends every call and command of this run. */
  signal?: AbortSignal;
  /** Where each model reports what it is doing. */
  feed?: Feed;
  /** Whether the team may read a copy of a folder outside the project. */
  permit?: (path: string, about: string) => Promise<boolean>;
  /** Called once there is work to do, before any worker starts. False stops the run. */
  ready?: (state: RunState) => Promise<{ test?: string } | false | undefined>;
  /** Workers with real tools: how to ask about each one, for the copy they work in. */
  tools?: (cwd: string) => Permit;
  onTool?: (call: ToolCall) => void;
}

export const integrationDir = (id: string) => join(runDir(id), "integration");
export const taskDir = (id: string, task: number) => join(runDir(id), `task-${task}`);
export const seedDir = (id: string) => join(runDir(id), "seed");
const taskBranch = (id: string, task: number) => `kanmuru-task/${id}/${task}`;

/** Where git commands for a run go: your project, or the private copy of your folder. */
export const gitHome = (state: RunState) => state.gitRepo ?? state.repo;

/** Files that change what runs on this computer, or what a later agent is told. */
const PROTECTED =
  /(^|\/)(\.claude|\.kanmuru|\.opencode|\.github|\.husky)\/|(^|\/)(package\.json|opencode\.jsonc?|\.mcp\.json|kanmuru\.config\.json|CLAUDE(\.local)?\.md|AGENTS\.md|\.env[^/]*)$/i;
const TEST_FILE = /(^|\/)(tests?|__tests__|specs?)\/|[._-](test|spec)\.[a-z0-9]+$|(^|\/)test_[^/]+$|Tests?\.(java|kt|cs)$/i;
export const isTestFile = (path: string) => TEST_FILE.test(path);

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

/** What a file holds right now, so an approval covers what you looked at and no more. */
function fingerprint(dir: string, path: string): string {
  try {
    return createHash("sha1").update(readFileSync(join(dir, path))).digest("hex");
  } catch {
    return "gone";
  }
}

export async function createRun(repo: string, goal: string): Promise<RunState> {
  const id = newRunId();
  // A repository with no commit yet has nothing to branch from: treat it as a folder.
  const ok = (await git.isGit(repo)) && (await git.tryGit(repo, "rev-parse", "--verify", "-q", "HEAD")).code === 0;
  let base = "";
  let branch = "";
  if (ok) {
    base = await git.head(repo);
    branch = `kanmuru/${id}`;
    await git.addWorktree(repo, integrationDir(id), branch, base);
  }
  // A plain folder is only copied once there is work, so questions are answered at once.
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
  /** Where the token count last started over. */
  counted: number;
  failedInRow = 0;
  workerTurn: number;
  merging: Promise<unknown> = Promise.resolve();
  /** Your checkout as it was when this invocation started. */
  checkout = "";
  breach?: string;
  skills: Skill[];
  noted = new Set<string>();
  /** Each task's commands, including those still running in the background. */
  jobs = new Map<number, Jobs>();

  constructor(state: RunState, deps: Deps) {
    this.state = state;
    this.deps = deps;
    this.config = deps.config;
    this.skills = availableSkills(state.repo, deps.config.skills);
    this.firstCall = state.calls.length;
    this.counted = this.firstCall;
    this.workerTurn = state.tasks.length;
    for (const task of state.tasks) if (task.status === "working") task.status = "queued";
    if (state.guarded) this.guard();
  }

  /** From here, commands need your OK. */
  guard(): void {
    if (this.config.shell === "allow" || this.config.shell === "dangerous") this.config = { ...this.config, shell: "ask" };
  }

  log(line: string): void {
    this.state.log.push(`${new Date().toISOString().slice(11, 19)} ${line}`);
    this.deps.log?.(line);
    saveState(this.state);
  }

  talk(from: string, to: string, text: string): void {
    this.deps.feed?.say(from, to, prompts.clampWords(text.replace(/\s+/g, " "), 60));
  }

  limitReached(): string | undefined {
    const { limits } = this.config;
    const used = this.state.calls.slice(this.firstCall).reduce((sum, c) => addUsage(sum, c.usage), noUsage());
    if (Date.now() - this.started > limits.minutes * 60_000) return `the ${limits.minutes} minute limit`;
    if (used.costUsd >= limits.usdPerRun) return `the $${limits.usdPerRun} spend limit`;
    if (this.breach) return this.breach;
    if (this.deps.stopped?.()) return this.deps.stopped();
    if (this.failedInRow >= limits.failedInRow) return `${this.failedInRow} tasks failed in a row`;
    return undefined;
  }

  /**
   * The token limit does not stop a run. Close to it, every worker drops its long
   * session, which is what costs the tokens, and the count starts over. The time
   * and money limits still stop a run.
   */
  compactIfNear(): void {
    const used = this.state.calls.slice(this.counted).reduce((sum, c) => addUsage(sum, c.usage), noUsage());
    if (totalTokens(used) < this.config.limits.tokensPerRun * 0.8) return;
    this.counted = this.state.calls.length;
    for (const task of this.state.tasks) if (task.sessionId && task.status !== "done") task.compact = true;
    this.log("close to the token limit: compacting and carrying on");
  }

  /** One model call. A lead or critic that hangs is replaced by the spare model. */
  async call(role: Role, spec: string, prompt: string, cwd: string, sessionId?: string, task?: number, lane = ""): Promise<AgentResult> {
    const first = await this.once(role, spec, prompt, cwd, sessionId, task, lane);
    const spare = this.config.fallback;
    // A hung worker is replaced by the task's own loop.
    if (!first.hung || role === "work" || spec === spare || this.deps.stopped?.() || this.breach) return { ...first, ran: spec };
    this.log(`${spec} went quiet, so ${spare} is stepping in`);
    return { ...(await this.once(role, spare, prompt, cwd, undefined, task)), ran: spare };
  }

  async once(role: Role, spec: string, prompt: string, cwd: string, sessionId?: string, task?: number, lane = ""): Promise<AgentResult> {
    const started = Date.now();
    const abort = new AbortController();
    const stop = () => abort.abort();
    this.deps.signal?.addEventListener("abort", stop, { once: true });
    if (this.deps.signal?.aborted) stop();
    const key = role === "plan" ? "lead" : role === "work" ? `#${task}${lane}` : `${role === "review" ? "review" : "advice"} #${task}`;
    const title = task === undefined ? this.state.goal : (this.byId(task)?.title ?? "");
    const seat = this.deps.feed?.start({ key, role, model: spec, task, title }, stop);
    let result: AgentResult;
    try {
      const [name, model] = splitSpec(spec);
      const adapter = this.deps.adapters[name];
      if (!adapter) throw new Error(`There is no "${name}" adapter.`);
      const effort = this.effortFor(role, spec, task);
      const { callMinutes, idleMinutes } = this.config.limits;
      // A shell starts only in a copy: a worker's, or the lead's once there is one.
      const shell = this.config.shell === "allow" && (role === "work" || (role === "plan" && cwd !== this.state.repo));
      const mcp = !this.state.guarded && (role === "work" || role === "plan");
      // Workers use real tools in their copy, and ask like solo mode does.
      const permit = role === "work" && adapter.agent ? this.deps.tools?.(cwd) : undefined;
      const onEvent = (event: AgentEvent) => (event.kind === "call" ? this.deps.onTool?.(event) : seat?.event(event));
      result = await adapter.run({ role, prompt, cwd, shell, mcp, model, sessionId, effort, timeoutMs: callMinutes * 60_000, idleMs: idleMinutes * 60_000, signal: abort.signal, onEvent, permit });
    } catch (error) {
      result = { ok: false, text: "", usage: noUsage(), error: (error as Error).message };
    }
    this.deps.signal?.removeEventListener("abort", stop);
    const seconds = Math.round((Date.now() - started) / 1000);
    if (result.error?.startsWith(WRONG_FOLDER)) this.breach = result.error;
    if (!this.breach && this.checkout && (await this.snapshot()) !== this.checkout) {
      this.breach = `your checkout at ${this.state.repo} changed during the run. Check it with git status`;
    }
    if (this.breach) result = { ...result, ok: false, error: this.breach };
    const made = { task, role, model: spec, usage: result.usage, ok: result.ok, seconds };
    this.state.calls.push(made);
    // Marked done only once it is counted, so the token total never dips.
    seat?.done(result.ok, result.ok ? result.text : (result.error ?? ""));
    logCall(this.state, made);
    saveState(this.state);
    if (result.note && !this.noted.has(result.note)) {
      this.noted.add(result.note);
      this.log(result.note);
    }
    return result;
  }

  /** This worker model uses its own tools and asks through Kanmuru. */
  realTools(spec: string): boolean {
    return Boolean(this.deps.tools && this.deps.adapters[splitSpec(spec)[0]]?.agent);
  }

  effortFor(role: Role, spec: string, task?: number): string | undefined {
    const { effort, workers, fallback } = this.config;
    if (role === "plan") return effort.lead;
    if (role !== "work") return effort.reviewer;
    if (task !== undefined && this.byId(task)?.escalated) return effort.escalation;
    if (spec === fallback && !workers.includes(spec)) return effort.fallback;
    return effort.workers;
  }

  /** One cheap classifier call: does this goal need a full team run, or can one worker handle it? */
  async isSmallGoal(): Promise<boolean> {
    const classifier = [...this.config.workers, this.config.fallback][0];
    const [name] = splitSpec(classifier);
    const adapter = this.deps.adapters[name];
    const prompt = `You are a classifier. Say exactly ONE word: SMALL or BIG.

Decide whether this goal needs a whole team (lead splits it into tasks, workers do each, a reviewer checks each) or whether one worker could do it alone in a single edit.

- SMALL: one file changed, or one simple function added/fixed, no new dependencies, tests obvious.
- BIG: multiple files, new architecture, unclear scope, or anything you would split up.

Goal: ${this.state.goal}

Reply with exactly: SMALL or BIG. Nothing else.`;
    const result = await adapter.run({
      role: "plan",
      prompt,
      cwd: this.state.repo,
      model: classifier,
      shell: false,
      mcp: false,
      effort: this.effortFor("plan", classifier),
      timeoutMs: this.config.limits.callMinutes * 60_000,
      idleMs: this.config.limits.idleMinutes * 60_000,
      signal: this.deps.signal,
    });
    return result.ok && /^SMALL\b/i.test(result.text.trim());
  }

  /** Small goal: one task, one worker, no planning phase. Skips the lead's
   *  task-splitting call and runs a single worker straight through test,
   *  review and merge. */
  async directRun(): Promise<void> {
    const task: Task = {
      id: 1,
      title: this.state.goal.slice(0, 60),
      instructions: this.state.goal,
      dependsOn: [],
      skills: [],
      status: "queued",
      model: this.config.workers[0],
      attempts: 0,
      escalated: false,
      sent: 0,
      inbox: [],
    };
    this.state.tasks.push(task);
    await this.runTask(task);
  }

  async go(): Promise<void> {
    try {
      this.checkout = await this.snapshot();
      // Direct path: small goals go straight to one worker, no planning phase.
      // Shell sessions keep their own `ready` confirmation flow.
      if (
        !this.state.tasks.length &&
        !this.state.loop &&
        !this.state.kind &&
        !this.state.answer &&
        !this.deps.ready &&
        this.state.isGit !== false
      ) {
        const small = await this.isSmallGoal();
        if (small) {
          await this.directRun();
          await this.deliver();
          return;
        }
      }
      await this.plan();
      if (this.state.tasks.length) await this.prepare();
      if (await this.confirmed()) {
        do {
          this.state.status = "running";
          this.state.stopReason = undefined;
          await this.schedule();
        } while (await this.again());
      }
      await this.deliver();
    } catch (error) {
      this.state.status = "stopped";
      this.state.stopReason = this.deps.stopped?.() ?? (error as Error).message;
      this.log(`stopped: ${this.state.stopReason}`);
      await this.deliver().catch((failed: Error) => this.log(`could not copy the work back: ${failed.message}`));
    } finally {
      for (const jobs of this.jobs.values()) jobs.stop();
    }
    saveState(this.state);
  }

  /** Lets you settle how the work is checked, now that there is work. */
  async confirmed(): Promise<boolean> {
    if (!this.deps.ready || !this.state.tasks.some((t) => t.status !== "done")) return true;
    const answer = await this.deps.ready(this.state);
    if (answer === false) {
      this.state.status = "stopped";
      this.state.stopReason = "you stopped it before the workers started. /resume carries on";
      return false;
    }
    if (answer) {
      this.config = { ...this.config, test: answer.test };
      this.state.commands = { ...this.state.commands, test: answer.test };
    }
    return true;
  }

  /** For a plain folder: copies it into a private repository to work in. */
  async prepare(): Promise<void> {
    const { state } = this;
    if (state.isGit !== false || state.gitRepo) return;
    this.log("copying this folder to work on");
    const dir = seedDir(state.id);
    state.base = await shadow.seed(state.repo, dir);
    state.branch = `kanmuru/${state.id}`;
    await git.addWorktree(dir, integrationDir(state.id), state.branch, state.base);
    state.gitRepo = dir;
    this.share(integrationDir(state.id));
    this.checkout = await this.snapshot();
    saveState(state);
  }

  /** Copies the work merged so far back into a plain folder. */
  async deliver(): Promise<void> {
    const { state } = this;
    if (state.isGit !== false || !state.gitRepo || this.breach) return;
    const head = await git.head(integrationDir(state.id));
    const changed = await shadow.deliver(integrationDir(state.id), state.repo, state.delivered ?? state.base, head, join(runDir(state.id), "before"));
    state.delivered = head;
    if (changed.length) this.log(`copied ${changed.length} file${changed.length === 1 ? "" : "s"} into your folder`);
  }

  /** Where the lead reads: the run's copy, or your folder while there is none. */
  planDir(): string {
    const copy = integrationDir(this.state.id);
    return existsSync(copy) ? copy : this.state.repo;
  }

  /** Puts the folders you shared next to the work. */
  share(dir: string): string[] {
    return (this.state.refs ?? []).map((path) => copyRef(path, dir));
  }

  /** A lead turn, asking you first when it wants to read outside the project. */
  async lead(prompt: string, sessionId?: string): Promise<AgentResult> {
    const whole = prompt;
    for (let asked = 0; ; asked++) {
      const at = this.planDir();
      const result = await this.leadTurn(prompt, at, sessionId);
      const wanted = result.ok ? parseReads(result.text) : [];
      if (!wanted.length || asked >= 6) return result;
      const answer = await this.grant(wanted);
      // Without the same model's session in the same folder, it needs the whole request again.
      sessionId = result.ran === this.config.planner && this.planDir() === at ? result.sessionId : undefined;
      prompt = sessionId ? answer : `${whole}\n\n${answer}`;
    }
  }

  /** The lead may look around its copy with a shell. What it leaves there is dropped. */
  async leadTurn(prompt: string, dir: string, sessionId?: string): Promise<AgentResult> {
    const tidy = (this.config.shell === "allow" || this.config.shell === "dangerous") && dir !== this.state.repo;
    const head = tidy ? await git.head(dir) : "";
    const extra = async () => (await git.git(dir, "ls-files", "-z", "--others", "--exclude-standard")).split("\0").filter(Boolean);
    const before = new Set(tidy ? await extra() : []);
    const result = await this.call("plan", this.config.planner, prompt, dir, sessionId);
    if (tidy) {
      await git.git(dir, "reset", "-q", "--hard", head);
      for (const file of await extra()) if (!before.has(file)) rmSync(join(dir, file), { force: true });
    }
    return result;
  }

  grant(paths: string[]): Promise<string> {
    if (!this.deps.permit) for (const path of paths) this.log(`the lead wants to read ${path}: run again with --read to allow it`);
    return grantReads(paths, {
      permit: this.deps.permit,
      // Copies never go into your own folder.
      into: async () => {
        await this.prepare();
        return this.planDir();
      },
      shared: (path) => {
        this.state.refs = [...new Set([...(this.state.refs ?? []), path])];
        this.log(`reading a copy of ${path}`);
      },
    });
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
    const { repo, isGit, gitRepo } = this.state;
    if (isGit === false) return gitRepo ? shadow.folderStatus(gitRepo, repo) : "";
    const status = await git.git(repo, "--no-optional-locks", "status", "--porcelain", "--untracked-files=all");
    const diff = await git.git(repo, "diff", "HEAD");
    return `${status}\n${createHash("sha1").update(diff).digest("hex")}`;
  }

  async plan(): Promise<void> {
    if (this.state.tasks.length || this.state.answer) return;
    const { limits, planner } = this.config;
    const test = this.testName();
    let facts = this.state.context ?? "";
    if (wantsIssues(this.state.goal)) {
      this.log("reading your open GitHub issues");
      facts += await readIssues(this.state.repo, this.state.goal);
      // Other people wrote that text: no unattended commands, no MCP servers.
      this.state.guarded = true;
      if (this.config.shell === "allow" || Object.keys(this.config.mcp).length) this.log("this goal reads GitHub issues, so commands need your OK and MCP servers are off");
      this.guard();
    }
    this.log(`planning with ${planner}`);
    let shared: string[] = [];
    // With a shell, or folders to share, the lead works in the copy from the start.
    if ((this.config.shell === "allow" || this.config.shell === "dangerous") || this.state.refs?.length) {
      try {
        await this.prepare();
        shared = this.share(this.planDir());
      } catch (error) {
        if (this.state.refs?.length) throw error;
        this.log("this folder is too big to copy, so the lead can read it but not run commands");
      }
    }
    const commands = this.config.shell === "allow" && this.planDir() !== this.state.repo;
    if (existsSync(integrationDir(this.state.id))) installSkills(this.skills, integrationDir(this.state.id));
    let prompt = prompts.planPrompt(this.state.goal, limits.tasks, test, skillList(this.skills), facts, shared, commands) + (this.state.kind === "debug" ? prompts.DEBUG_PLAN : "") + this.pinned("lead");
    if (!this.state.guarded) prompt += prompts.mcpLine(Object.keys(this.config.mcp));
    // Better said now than after a plan that can never be copied.
    if (this.state.isGit === false && !this.state.gitRepo && !shadow.fits(this.state.repo)) prompt += prompts.TOO_BIG;
    let sessionId: string | undefined;
    for (let attempt = 0; ; attempt++) {
      const result = await this.lead(prompt, sessionId);
      if (!result.ok) throw new Error(`Planning failed: ${result.error}`);
      this.state.answer = prompts.parseAnswer(result.text);
      if (this.state.answer) return;
      try {
        this.addTasks(prompts.parsePlan(result.text, limits.tasks));
        return;
      } catch (error) {
        if (attempt > 0) throw error;
        sessionId = result.ran === planner ? result.sessionId : undefined;
        prompt = `${sessionId ? "" : `${prompt}\n\n`}That could not be read: ${(error as Error).message} Reply with the JSON list only.`;
      }
    }
  }

  /** Numbers new tasks after the ones already there, and hands each to a worker. */
  addTasks(planned: ReturnType<typeof prompts.parsePlan>): void {
    const last = Math.max(0, ...this.state.tasks.map((t) => t.id));
    const ids = new Map(planned.map((t, i) => [t.id, last ? last + i + 1 : t.id]));
    const added: Task[] = planned.map((t) => ({
      ...t,
      title: this.local(t.title),
      instructions: this.local(t.instructions),
      id: ids.get(t.id)!,
      dependsOn: t.dependsOn.map((d) => ids.get(d)!),
      status: "queued",
      model: this.config.workers[this.workerTurn++ % this.config.workers.length],
      attempts: 0,
      escalated: false,
      sent: 0,
      inbox: [],
    }));
    this.state.tasks.push(...added);
    for (const t of added) this.log(`planned ${t.id}: ${t.title}`);
  }

  /** A worker has its own copy, so a full path to yours would send it outside. */
  local(text: string): string {
    let out = text;
    for (const root of [integrationDir(this.state.id), this.state.repo]) {
      for (const spelled of [root, root.replaceAll("\\", "/")]) {
        const exact = spelled.replace(/[\\/]+$/, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        out = out.replace(new RegExp(`${exact}([\\\\/]|(?![\\w-]))`, "gi"), (_, separator: string) => (separator ? "" : "."));
      }
    }
    return out;
  }

  /** Loop mode: asks the lead whether the goal is met, and plans what is left. */
  async again(): Promise<boolean> {
    const { state } = this;
    const { loop } = state;
    if (!loop || loop.done !== undefined || state.status !== "finished") return false;
    if (!state.tasks.length || state.tasks.some((t) => t.status !== "done")) return false;
    const stop = this.limitReached();
    if (stop) return this.halt(stop);
    this.log(`loop round ${loop.round}: checking whether the goal is met`);
    const result = await this.lead(prompts.loopPrompt(state.goal, state.tasks, this.config.limits.tasks, this.testName(), this.config.shell === "allow") + this.pinned("lead"));
    if (!result.ok) return this.halt(`checking the goal failed: ${result.error}`);
    const met = /(?:^|\n)[ \t*]*DONE:\**[ \t]*([\s\S]*)/.exec(result.text);
    if (met && !result.text.includes('"instructions"')) {
      loop.done = met[1].trim() || "the goal is met";
      this.log(`goal met: ${loop.done.split("\n")[0]}`);
      return false;
    }
    if (loop.round >= loop.max) return this.halt(`the ${loop.max} round limit of this loop`);
    loop.round++;
    this.addTasks(prompts.parsePlan(result.text, this.config.limits.tasks));
    return true;
  }

  halt(reason: string): false {
    this.state.status = "stopped";
    this.state.stopReason = reason;
    this.log(`stopped: ${reason}`);
    return false;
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
      const yes = /^\s*allow\b/i.test(answer);
      // An answer covers only what it was asked about.
      if (task.shellPending?.length) task.shellOk = yes;
      else if (yes && task.held) task.approved = { ...task.approved, ...task.held };
      task.held = undefined;
      task.status = "queued";
      task.attempts = 0;
      task.question = undefined;
      task.inbox.push({ from: "the user", text: answer });
      this.failedInRow = 0;
      this.talk("you", `#${task.id}`, answer);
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
    this.talk(`#${task.id}`, "you", question);
    // The whole question, so a command you are asked about is in front of you.
    this.log(`task ${task.id} is waiting for you: ${question}`);
  }

  drain(task: Task): Message[] {
    const messages = task.inbox;
    task.inbox = [];
    return messages;
  }

  deliverMessages(from: Task, messages: prompts.Reply["messages"]): void {
    for (const message of messages) {
      if (from.sent >= this.config.limits.messages) return this.log(`task ${from.id}: message limit reached`);
      const to = this.byId(message.to);
      if (!to || to.id === from.id || to.status === "done") {
        this.log(`task ${from.id}: message to task ${message.to} could not be delivered`);
        continue;
      }
      from.sent++;
      to.inbox.push({ from: `task ${from.id}`, text: prompts.clampWords(message.text) });
      this.talk(`#${from.id}`, `#${to.id}`, message.text);
      this.log(`task ${from.id} -> task ${to.id}: ${prompts.clampWords(message.text, 20)}`);
    }
  }

  shell(command: string, cwd: string, signal = this.deps.signal) {
    return runProcess(command, [], { cwd, shell: true, timeoutMs: this.config.limits.callMinutes * 60_000, signal, env: git.noPushEnv() });
  }

  jobsFor(task: Task, dir: string): Jobs {
    let jobs = this.jobs.get(task.id);
    if (jobs) return jobs;
    const one = async (command: string, signal: AbortSignal) => {
      const result = await this.shell(command, dir, signal);
      return `$ ${command}\n${tail(result.stdout, 200)}${result.stderr ? `\nSTDERR:\n${tail(result.stderr)}` : ""}${result.timedOut ? " (timed out)" : ""}`;
    };
    jobs = new Jobs(one, this.config.limits.backgroundSeconds * 1000, (command) => this.log(`task ${task.id}: moved to the background: ${command}`), this.deps.signal);
    this.jobs.set(task.id, jobs);
    return jobs;
  }

  told(output: string): string {
    return `Shell output:\n${output}\nContinue the task.`;
  }

  /** The test command as the lead is told it. */
  testName(): string | undefined {
    const { test } = this.config;
    if (test !== TOUCHED) return test;
    const folders = testParts(this.state.repo).map((part) => part.folder || ".");
    return `the tests of each part you change (${folders.join(", ")})`;
  }

  /** Runs the tests of the copy at `cwd`. `since` is the commit the change is measured from. */
  async runTest(cwd: string, since: string): Promise<string | undefined> {
    const { test } = this.config;
    if (!test) return undefined;
    if (test !== TOUCHED) return this.check(test, cwd);
    const files = (await git.git(cwd, "diff", "--name-only", "--no-renames", "-z", since, "HEAD")).split("\0").filter(Boolean);
    for (const part of touched(testParts(this.state.repo), files)) {
      for (const command of partCommands(part, cwd, this.state.repo)) {
        const broken = await this.check(command, join(cwd, part.folder));
        if (broken) return `${part.folder || "."}: ${command}\n${broken}`;
      }
    }
    return undefined;
  }

  async check(command: string, cwd: string): Promise<string | undefined> {
    const result = await this.shell(command, cwd);
    if (result.code === 0 && !result.timedOut) return undefined;
    return `The tests failed${result.timedOut ? " (timed out)" : ""}:\n${tail(`${result.stdout}\n${result.stderr}`)}`;
  }

  async changes(task: Task, dir: string): Promise<string[]> {
    const changed = await git.stagedChanges(dir, task.startRef!);
    const hidden = await git.git(dir, "ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--", ...HIDDEN_PATHS.map((path) => `:(icase)${path}`));
    return [...changed, ...hidden.split("\0").filter(Boolean)];
  }

  async runTask(task: Task): Promise<void> {
    const { config, state } = this;
    const dir = taskDir(state.id, task.id);
    if (!existsSync(dir)) {
      task.startRef = await git.head(integrationDir(state.id));
      await git.addWorktree(gitHome(state), dir, taskBranch(state.id, task.id), task.startRef);
    }
    const unready = await this.setUp(dir);
    if (unready) return this.fail(task, unready);
    installSkills(this.skills, dir);
    const shared = this.share(dir);
    this.log(`task ${task.id} on ${task.model}: ${task.title}`);
    this.talk("lead", `#${task.id}`, task.title);
    const first = () =>
      prompts.workPrompt(task, state.tasks, this.drain(task), this.realTools(task.model) && this.config.shell !== "deny" ? "allow" : this.config.shell, shared) + (state.kind === "debug" ? prompts.DEBUG_WORK : "") + skillMenu(this.skills, task.skills) + this.pinned("workers");
    let prompt: string;
    if (task.shellPending?.length) {
      // Commands you were asked about: run them now, or say they were declined.
      const list = task.shellPending;
      const told = task.shellOk ? this.told(await this.jobsFor(task, dir).start(list)) : "Shell access was declined. Continue without it.";
      task.shellPending = undefined;
      task.shellOk = undefined;
      prompt = task.sessionId ? prompts.followUp(told, this.drain(task)) : `${first()}\n\n${told}`;
    } else {
      prompt = task.sessionId ? prompts.followUp("Continue the task.", this.drain(task)) : first();
    }
    let followUps = 0;

    if (state.kind === "race" && !task.raced && !task.sessionId) {
      task.raced = true;
      const winner = await this.race(task, dir, prompt);
      if (this.deps.stopped?.()) {
        task.raced = false;
        task.status = "queued";
        return;
      }
      if (winner) {
        task.model = winner;
        const outcome = await this.accept(task, dir);
        if (!outcome) {
          task.status = "done";
          this.failedInRow = 0;
          return this.log(`task ${task.id} done`);
        }
        if ("ask" in outcome) return this.ask(task, outcome.ask);
        task.attempts++;
        prompt = `${prompt}\n\nThis folder holds an earlier attempt. The problem:\n${outcome.redo}`;
      }
    }
    const tried = new Set([task.model]);
    let said = "";

    for (;;) {
      if (this.limitReached()) {
        task.status = "queued";
        return;
      }
      this.compactIfNear();
      if (task.compact && task.sessionId) {
        task.sessionId = undefined;
        const before = [task.note && `Your note: ${task.note}`, said && `You last said: ${prompts.clampWords(said, 150)}`].filter(Boolean).join("\n");
        prompt = `${first()}\n\nYou were already on this task, and this folder holds your work so far. Look at it and do not redo it.\n${before}\n\n${prompt}`;
      }
      task.compact = undefined;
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
      said = result.text;
      const reply = prompts.parseReply(result.text);
      if (reply.note) task.note = reply.note;
      this.deliverMessages(task, reply.messages);

      if (reply.shell.length) {
        const most = config.limits.shellRounds;
        const rounds = (task.shellRounds = (task.shellRounds ?? 0) + 1);
        if (config.shell === "deny" || rounds > most) {
          if (rounds > most + 1) return this.fail(task, "It kept asking to run commands.");
          const why = config.shell === "deny" ? "Shell access is disabled." : "You have used all your shell requests.";
          prompt = prompts.followUp(`${why} Your SHELL: requests were not run. Continue without them.`, this.drain(task));
          continue;
        }
        if (config.shell === "ask" || config.shell === "dangerous") {
          // Dangerous mode: read-only commands run, everything else waits for you.
          const destructive = reply.shell.filter((c) => config.shell === "dangerous" ? !isReadOnly(c) : true);
          const free = config.shell === "dangerous" ? reply.shell.filter((c) => isReadOnly(c)) : [];
          if (free.length) {
            prompt = prompts.followUp(this.told(await this.jobsFor(task, dir).start(free)), this.drain(task));
            if (!destructive.length) continue;
          }
          task.shellPending = [...destructive];
          const plural = destructive.length === 1 ? "" : "s";
          return this.ask(task, `The worker wants to run${plural}:\n${destructive.join("\n")}\nAnswer "allow" to run exactly these${plural}, or anything else to decline.`);
        }
        prompt = prompts.followUp(this.told(await this.jobsFor(task, dir).start(reply.shell)), this.drain(task));
        continue;
      }

      // Nothing is checked while a command is still changing the folder.
      const jobs = this.jobs.get(task.id);
      if (jobs?.busy) {
        prompt = prompts.followUp(this.told(await jobs.wait()), this.drain(task));
        continue;
      }

      const changed = await this.changes(task, dir);
      const risky = changed.filter((path) => isProtected(path) && task.approved?.[path] !== fingerprint(dir, path));
      if (risky.length) {
        task.held = Object.fromEntries(risky.map((path) => [path, fingerprint(dir, path)]));
        return this.ask(task, `It changed protected files: ${risky.join(", ")}. Check them in ${dir}, then answer "allow".`);
      }
      if (reply.ask && task.sent < config.limits.messages) {
        task.sent++;
        this.talk(`#${task.id}`, "lead", reply.ask);
        this.log(`task ${task.id} asks the lead: ${prompts.clampWords(reply.ask, 20)}`);
        const advice = await this.call("advise", config.reviewer, prompts.advisePrompt(state.goal, task, reply.ask), dir, undefined, task.id);
        if (!advice.ok) return this.ask(task, reply.ask);
        const parsed = prompts.parseAdvice(advice.text);
        if ("needsUser" in parsed) return this.ask(task, parsed.needsUser);
        this.talk("lead", `#${task.id}`, parsed.answer);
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

  /** Debug mode: the new test has to fail once the fix is taken back out. */
  async proof(task: Task, dir: string): Promise<string | undefined> {
    if (!this.config.test) return undefined;
    const names = (await git.git(dir, "diff", "--name-only", "--no-renames", "-z", task.startRef!, "HEAD")).split("\0").filter(Boolean);
    const fix = names.filter((name) => !isTestFile(name));
    if (fix.length === names.length) return "Add a test that fails without your fix.";
    if (!fix.length) return "You added a test but have not fixed the bug yet.";
    await git.git(dir, "restore", `--source=${task.startRef}`, "--staged", "--worktree", "--", ...fix.map((name) => `:(literal)${name}`));
    const fails = await this.runTest(dir, task.startRef!);
    await git.git(dir, "reset", "-q", "--hard", "HEAD");
    return fails ? undefined : "Your test passes even without your fix, so it does not catch the bug. Make it fail for the real reason.";
  }

  /** Race mode: two workers, one winner, whose work ends up in the task's folder. */
  async race(task: Task, dir: string, prompt: string): Promise<string | undefined> {
    const rival = [...this.config.workers, this.config.fallback].find((model) => model !== task.model);
    if (!rival) return undefined;
    this.log(`task ${task.id}: ${task.model} and ${rival} are racing`);
    const lanes = [
      { lane: "a", model: task.model },
      { lane: "b", model: rival },
    ].map((l) => ({ ...l, dir: `${dir}-${l.lane}` }));
    // Git adds worktrees one at a time.
    for (const l of lanes) if (!existsSync(l.dir)) await git.addWorktree(gitHome(this.state), l.dir, `${taskBranch(this.state.id, task.id)}-${l.lane}`, task.startRef!);
    const drafts = await Promise.all(lanes.map((l) => this.draft(task, l.model, l.lane, l.dir, prompt)));
    const good = drafts.filter((d) => d !== undefined);
    if (!good.length) {
      this.log(`task ${task.id}: neither got there, carrying on the usual way`);
      return undefined;
    }
    let winner = good[0];
    if (good.length === 2) {
      const judged = await this.call("review", this.config.reviewer, prompts.racePrompt(task, good[0].diff, good[1].diff), dir, undefined, task.id);
      if (judged.ok) winner = good[prompts.parsePick(judged.text)];
    }
    this.log(`task ${task.id}: ${winner.model} wins`);
    await git.git(dir, "reset", "-q", "--hard", winner.commit);
    return winner.model;
  }

  /** One racer's single try. Undefined when it is not worth judging. */
  async draft(task: Task, model: string, lane: string, dir: string, prompt: string): Promise<{ model: string; commit: string; diff: string } | undefined> {
    try {
      if (await this.setUp(dir)) return undefined;
      installSkills(this.skills, dir);
      this.share(dir);
      const result = await this.call("work", model, prompt, dir, undefined, task.id, lane);
      if (!result.ok || this.breach) return undefined;
      const changed = await this.changes(task, dir);
      // A racer that touched a protected file drops out: the usual way asks you about it.
      if (!changed.length || changed.some(isProtected)) return undefined;
      await git.commitStaged(dir, cleanTitle(task.title));
      if (await this.runTest(dir, task.startRef!)) return undefined;
      return { model, commit: await git.head(dir), diff: await git.diffFrom(dir, task.startRef!) };
    } catch (error) {
      this.log(`task ${task.id}: ${model} dropped out: ${(error as Error).message.split("\n")[0]}`);
      return undefined;
    }
  }

  /** Test, review, merge. Plain code runs the first and last step. */
  // (A small change that passes the tests is merged without the review: see changedLines.)
  async accept(task: Task, dir: string): Promise<Outcome> {
    try {
      await git.commitStaged(dir, cleanTitle(task.title));
    } catch (error) {
      return { redo: `The commit was refused: ${tail((error as Error).message)}` };
    }
    const broken = await this.runTest(dir, task.startRef!);
    if (broken) return { redo: broken };
    const unproven = this.state.kind === "debug" ? await this.proof(task, dir) : undefined;
    if (unproven) return { redo: unproven };

    const diff = await git.diffFrom(dir, task.startRef!);
    const credit = attributionIn(diff);
    if (credit) return { redo: `Remove this line that credits a model: ${credit}` };
    // Speed: a small change the tests already passed needs no second opinion.
    if (this.config.test && this.state.kind !== "debug" && changedLines(diff) <= this.config.limits.skipReviewLines) {
      this.talk("critic", `#${task.id}`, "skipped: small change, tests pass");
      const merged = this.merging.then(() => this.merge(task, dir));
      this.merging = merged.catch(() => {});
      return merged;
    }
    const followed = task.skills.filter((name) => this.skills.some((s) => s.name === name));
    const guides = followed.length ? `\n\nThe worker was told to follow these. Open one if you need it to judge: ${followed.map(skillFile).join(", ")}` : "";
    const prompt = prompts.reviewPrompt(task, diff, Boolean(this.config.test)) + (this.state.kind === "debug" ? prompts.debugReview(Boolean(this.config.test)) : "") + guides + this.pinned("reviewer");
    const review = await this.call("review", this.config.reviewer, prompt, dir, undefined, task.id);
    if (!review.ok) return { ask: `The review could not run: ${review.error}. Answer anything to try again.` };
    const verdict = prompts.parseVerdict(review.text);
    this.talk("critic", `#${task.id}`, verdict.approved ? "approved" : verdict.notes);
    if (!verdict.approved) return { redo: `The reviewer rejected it: ${verdict.notes}` };

    // One merge at a time: they all go into the same folder.
    const merged = this.merging.then(() => this.merge(task, dir));
    this.merging = merged.catch(() => {});
    return merged;
  }

  async merge(task: Task, dir: string): Promise<Outcome> {
    const integration = integrationDir(this.state.id);
    const before = await git.head(integration);
    // Nothing else came in since the task started, so this is the code just tested.
    const tested = before === task.startRef;
    const ok = await git.squashMerge(integration, taskBranch(this.state.id, task.id), cleanTitle(task.title));
    let problem = ok ? undefined : "Another task changed the same lines first.";
    if (ok && !tested) {
      // Two tasks can pass alone and still break each other.
      const broken = (await this.setUp(integration)) ?? (await this.runTest(integration, before));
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
}

/** Lines a diff adds or removes, headers not counted. */
export function changedLines(diff: string): number {
  return diff.split("\n").filter((line) => /^[+-]/.test(line) && !/^(\+\+\+|---)( |$)/.test(line)).length;
}
