import { existsSync } from "node:fs";
import { join } from "node:path";
import { customCommands, expand, FOLDER } from "./project.ts";
/** The interactive session: type a goal, watch the work, steer with "/". */
import { adapters as realAdapters, main } from "./cli.ts";
import { loadConfig, projectSuggests, type Config } from "./config.ts";
import { git, tryGit } from "./git.ts";
import { killAll } from "./proc.ts";
import { createRun, execute } from "./runner.ts";
import { latestRun, saveState, writeAnswer } from "./store.ts";
import type { Adapter, RunState } from "./types.ts";
import { Screen, type ScreenOptions, type View } from "./ui/screen.ts";
import { clean, painter } from "./ui/style.ts";
import { commandList, detected } from "./ui/suggest.ts";
import { clock, event, note, problem, said, shortModel, stage, summary, thousands, tokensOf, welcome, type Busy } from "./ui/views.ts";

export interface ShellOptions {
  repo: string;
  input?: ScreenOptions["input"];
  output?: ScreenOptions["output"] & { isTTY?: boolean };
  /** Replaced in tests. */
  config?: () => Config;
  adapters?: (config: Config, runId: string) => Record<string, Adapter>;
}

const KEYS = "Change a model: /model lead claude:sonnet (or reviewer, escalation, fallback, add, remove).\nThink harder or faster: /effort lead high (or workers, reviewer, all).\nType a goal and press Enter.\nTab or Right takes the grey suggestion. Up and Down pick from the list, or recall what you typed. Esc stops a run.";

/** "a \"b c\"" -> ["a", "b c"] */
export const splitArgs = (line: string): string[] =>
  [...line.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);

export async function shell(options: ShellOptions): Promise<void> {
  const { repo } = options;
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const config = options.config ?? (() => loadConfig(repo));
  const makeAdapters = options.adapters ?? realAdapters;
  const color = Boolean(output.isTTY) && !process.env.NO_COLOR;
  const paint = painter(color);
  const columns = () => Math.max(32, output.columns || 80);

  let settings = config();
  let test = settings.test;
  let setup = settings.setup;
  let testDecided = Boolean(test);
  /** A goal waiting for the answer to "how do I test this?" */
  let pendingGoal: string | undefined;
  let running: { state?: RunState; stop?: string; since: number } | undefined;
  let work: Promise<void> = Promise.resolve();
  let frame = 0;
  const busy = new Set<Busy>();
  /** The welcome stays on screen, with its critters moving, until your first key. */
  let live: { beat: number; shown: string; timer: NodeJS.Timeout } | undefined;
  let testGuess: string | undefined;
  const listCommands = () =>
    commandList({
      repo,
      settings: () => settings,
      tasks: () => (running?.state ?? latestRun(repo))?.tasks ?? [],
      refresh: () => screen.refresh(),
    });
  const commands = listCommands();

  function view(width: number): View {
    const state = running?.state;
    const crew = settings.workers.length;
    const right = `${shortModel(settings.planner)} + ${crew} critter${crew === 1 ? "" : "s"}`;
    if (pendingGoal !== undefined) {
      const likely = testGuess;
      const placeholder = likely ? `${likely}  (Tab to use it, or Enter for none)` : "such as npm test, or press Enter for none";
      return { status: [], placeholder, suggestion: likely, asking: true, hint: "How should we check the work?", right };
    }
    if (!running) return { banner: live?.shown.split("\n"), status: [], placeholder: "what are we zooming on?", asking: false, hint: "/ for commands", right };
    const elapsed = Date.now() - running.since;
    const tasks = state?.tasks ?? [];
    const waiting = tasks.find((t) => t.status === "waiting");
    const facts = [clock(elapsed), `${thousands(state ? tokensOf(state) : 0)} tokens`, running.stop ? "stopping..." : "esc stops"];
    const rows = stage({ busy: [...busy], tasks, elapsed, frame, facts: facts.join(", ") }, width, paint, color);
    return {
      status: rows,
      placeholder: waiting ? `/answer ${waiting.id} your answer` : "/status, /answer or /stop",
      asking: Boolean(waiting),
      hint: "/ for commands",
      right,
    };
  }

  const screen = new Screen({
    input,
    output,
    paint,
    commands,
    view,
    touched: () => settle(),
    submit: (line) => void handle(line).catch((error: Error) => screen.print(problem(columns(), paint, error.message))),
    interrupt: () => {
      if (!running) return false;
      stop();
      return true;
    },
  });
  const say = (text: string) => screen.print(note(columns(), paint, text));
  const warn = (text: string) => screen.print(note(columns(), paint, text, "warn"));
  /** Command output, indented under what you typed. */
  const show = (text: string) => screen.print(clean(text).split("\n").flatMap((line) => screen.wrap(line, 2)).map((line) => `  ${line}`).join("\n"));
  const greeting = (beat?: number) => welcome({ project: repo, lead: settings.planner, workers: settings.workers, reviewer: settings.reviewer, effort: settings.effort, test, setup, suggests: setup ? undefined : projectSuggests(repo).setup, folder: existsSync(join(repo, FOLDER)) }, columns(), paint, color, beat);
  /** Moving needs the whole welcome on screen, with the input under it. */
  const fits = (text: string) => text.split("\n").length + 6 <= (output.rows || 30);

  /** Freezes the welcome where it is, as ordinary output. */
  function settle(): void {
    if (!live) return;
    clearInterval(live.timer);
    live = undefined;
    screen.print(greeting());
  }

  function banner(): void {
    const still = greeting();
    if (!output.isTTY || !fits(still)) return screen.print(still);
    const timer = setInterval(() => {
      if (!live) return;
      const next = greeting(++live.beat);
      if (!fits(next)) return settle();
      // Most beats nobody moves, so nothing is written.
      if (next === live.shown) return;
      live.shown = next;
      screen.refresh();
    }, 200);
    timer.unref();
    live = { beat: 0, shown: still, timer };
    screen.refresh();
  }

  async function drive(state: RunState): Promise<void> {
    const run = running!;
    run.state = state;
    const used = { ...config(), ...state.commands };
    const ticker = setInterval(() => {
      frame++;
      screen.refresh();
    }, 120);
    try {
      await execute(state, {
        config: used,
        adapters: makeAdapters(used, state.id),
        log: (line) => {
          const told = event(line, columns(), paint, (id) => state.tasks.find((t) => t.id === id));
          if (told) screen.print(told);
        },
        busy: (who) => {
          const entry = { ...who, since: Date.now() };
          busy.add(entry);
          screen.refresh();
          return () => busy.delete(entry);
        },
        stopped: () => run.stop,
      });
    } finally {
      clearInterval(ticker);
      running = undefined;
      busy.clear();
    }
    screen.print(summary(state, columns(), paint, Date.now() - run.since));
  }

  /** Only one run at a time. Errors are shown, never thrown at the prompt. */
  function launch(open: () => Promise<RunState>): void {
    running = { since: Date.now() };
    work = open()
      .then(drive)
      .catch((error: Error) => {
        running = undefined;
        screen.print(problem(columns(), paint, error.message));
      });
  }

  function startGoal(goal: string): void {
    launch(async () => {
      const dirty = await tryGit(repo, "status", "--porcelain");
      if (dirty.stdout.trim()) warn("Uncommitted changes are not included: workers start from your last commit.");
      const state = await createRun(repo, goal);
      state.commands = { test, setup };
      saveState(state);
      return state;
    });
  }

  function lastRun(): RunState {
    const state = latestRun(repo);
    if (!state) throw new Error("There is no run for this project yet.");
    return state;
  }

  function stop(): void {
    if (!running) return say("Nothing is running.");
    if (running.stop) return;
    running.stop = "you stopped it";
    warn("Stopping...");
    killAll();
  }

  async function command(line: string): Promise<void> {
    const [name, ...args] = splitArgs(line.slice(1));
    const rest = line.slice(1 + (name?.length ?? 0)).trim();
    switch (name) {
      case "help":
        return show(`${commands.map((c) => `/${c.name.padEnd(8)} ${c.hint}`).join("\n")}\n\n${KEYS}`);
      case "exit":
      case "quit":
        if (running) stop();
        return screen.close();
      case "clear":
        screen.wipe();
        return banner();
      case "stop":
        return stop();
      case "test":
        if (rest) [test, testDecided] = [rest, true];
        return say(`Test command: ${test ?? "none"}`);
      case "notest":
        [test, testDecided] = [undefined, true];
        return say("No tests: the review is the only check.");
      case "setup":
        if (rest) setup = rest;
        return say(`Setup command: ${setup ?? "none"}`);
      case "status":
      case "report":
        return screen.print(summary(running?.state ?? lastRun(), columns(), paint, undefined, true));
      case "resume": {
        if (running) return say("A run is already going.");
        const state = lastRun();
        return launch(async () => state);
      }
      case "answer": {
        const id = Number(args[0]);
        const text = rest.slice(args[0]?.length ?? 0).trim();
        const state = running?.state ?? lastRun();
        if (!state.tasks.some((t) => t.id === id) || !text) return warn("Use: /answer <task> your answer");
        writeAnswer(state.id, id, text);
        if (running) return say(`Sent to task ${id}.`);
        return launch(async () => state);
      }
      case "diff": {
        const state = lastRun();
        if (!state.isGit) return show("Not a git project: changes were copied directly to your folder.");
        return show((await git(repo, "diff", "--stat", `${state.base}..${state.branch}`)) || "No changes.");
      }
      case "take": {
        if (running) return say("Wait for the run to finish.");
        const state = lastRun();
        if (!state.isGit) return screen.print(note(columns(), paint, "Changes are already in your folder. Nothing to merge.", "done"));
        const merged = await tryGit(repo, "merge", "--ff-only", state.branch);
        if (merged.code === 0) return screen.print(note(columns(), paint, `Merged ${state.branch}. Nothing was pushed.`, "done"));
        return screen.print(problem(columns(), paint, `Git would not merge it:\n${(merged.stderr || merged.stdout).trim()}`));
      }
      case "init":
      case "usage":
      case "config":
      case "models":
      case "model":
      case "effort":
      case "shell":
      case "skill":
      case "mcp": {
        const lines: string[] = [];
        await main([name, "--repo", repo, ...args], (text) => lines.push(text));
        settings = config();
        // /init and /skill can add commands.
        commands.splice(0, commands.length, ...listCommands());
        return show(lines.join("\n"));
      }
      default: {
        const own = customCommands(repo).find((c) => c.name === name);
        if (!own) return warn("Unknown command. /help lists them.");
        if (running) return say("A run is going. Use /status, /answer or /stop.");
        const goal = expand(own, rest);
        // Show what it stands for before anything runs.
        say(`${own.fromProject ? "This project's" : "Your"} /${own.name}:\n${goal.length > 600 ? `${goal.slice(0, 600)}…` : goal}`);
        return begin(goal);
      }
    }
  }

  /** Starts on a goal, first asking how to test it if that is not settled. */
  function begin(goal: string): void {
    if (!testDecided) {
      pendingGoal = goal;
      testGuess = detected(repo).test[0];
      return warn("How should I test the work? Type a command, or press Enter for no tests.");
    }
    startGoal(goal);
  }

  async function handle(line: string): Promise<void> {
    const text = line.trim();
    if (pendingGoal !== undefined && !text.startsWith("/")) {
      const goal = pendingGoal;
      pendingGoal = undefined;
      [test, testDecided] = [text || undefined, true];
      screen.print(said(columns(), paint, text || "no tests"));
      return startGoal(goal);
    }
    if (!text) return;
    screen.print(said(columns(), paint, text));
    if (text.startsWith("/")) {
      // Any command drops the unanswered question.
      pendingGoal = undefined;
      return command(text);
    }
    if (running) return say("A run is going. Use /status, /answer or /stop.");
    begin(text);
  }

  screen.start();
  if (output.isTTY) screen.wipe();
  banner();
  await screen.closed;
  clearInterval(live?.timer);
  await work;
}
