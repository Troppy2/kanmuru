/** The interactive session: type a goal, watch the work, steer with "/". */
import { adapters as realAdapters, main } from "./cli.ts";
import { loadConfig, type Config } from "./config.ts";
import { git, tryGit } from "./git.ts";
import { killAll } from "./proc.ts";
import { createRun, execute } from "./runner.ts";
import { latestRun, saveState, writeAnswer } from "./store.ts";
import type { Adapter, RunState } from "./types.ts";
import { Screen, type Command, type ScreenOptions, type View } from "./ui/screen.ts";
import { clean, painter } from "./ui/style.ts";
import { clock, event, note, problem, said, shortModel, SPINNER, summary, taskRows, thousands, tokensOf, welcome } from "./ui/views.ts";

export interface ShellOptions {
  repo: string;
  input?: ScreenOptions["input"];
  output?: ScreenOptions["output"] & { isTTY?: boolean };
  /** Replaced in tests. */
  config?: () => Config;
  adapters?: (config: Config, runId: string) => Record<string, Adapter>;
}

const COMMANDS: Command[] = [
  { name: "status", hint: "what each task is doing" },
  { name: "answer", hint: "<task> <text>: reply to a waiting task", needsArgs: true },
  { name: "stop", hint: "stop the run (also Esc)" },
  { name: "resume", hint: "carry on the last run" },
  { name: "diff", hint: "files the last run changed" },
  { name: "take", hint: "merge the last run into your branch" },
  { name: "report", hint: "the last run's report" },
  { name: "test", hint: "<command>: how to check the work" },
  { name: "notest", hint: "skip tests" },
  { name: "setup", hint: "<command>: run once per copy, such as npm ci" },
  { name: "models", hint: "models OpenCode can use" },
  { name: "model", hint: "who does what, and changing it" },
  { name: "skill", hint: "list|hide|show|pin|unpin <name>", needsArgs: true },
  { name: "mcp", hint: "add|remove <name> ...", needsArgs: true },
  { name: "config", hint: "show the settings in use" },
  { name: "clear", hint: "clear the screen" },
  { name: "help", hint: "every command and key" },
  { name: "exit", hint: "leave" },
];

const KEYS = "Change a model: /model lead claude:sonnet (or reviewer, escalation, fallback, add, remove).\nType a goal and press Enter.\nTab completes a command. Up and Down recall what you typed. Esc stops a run.";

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

  function view(width: number): View {
    const state = running?.state;
    const right = `${shortModel(settings.planner)} leads ${settings.workers.length} worker${settings.workers.length === 1 ? "" : "s"}`;
    if (pendingGoal !== undefined) {
      return { status: [], placeholder: "such as npm test, or press Enter for none", asking: true, hint: "How should the work be tested?", right };
    }
    if (!running) return { status: [], placeholder: "Tell Kanmuru what to build", asking: false, hint: "/ for commands", right };
    const what = running.stop ? "Stopping" : state?.tasks.length ? "Working" : "Planning";
    const facts = [clock(Date.now() - running.since), `${thousands(state ? tokensOf(state) : 0)} tokens`, "esc to stop"];
    const head = ` ${paint("blue", SPINNER[frame % SPINNER.length], true)} ${paint("blue", `${what}…`)} ${paint("gray", `(${facts.join(" · ")})`)}`;
    const rows = state ? taskRows(state.tasks, width, paint) : [];
    const waiting = state?.tasks.find((t) => t.status === "waiting");
    return {
      status: [head, ...rows],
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
    commands: COMMANDS,
    view,
    submit: (line) => void handle(line).catch((error: Error) => screen.print(problem(columns(), paint, error.message))),
    interrupt: () => {
      if (!running) return false;
      stop();
      return true;
    },
  });
  const say = (text: string) => screen.print(note(columns(), paint, text));
  const warn = (text: string) => screen.print(note(columns(), paint, text, "amber"));
  /** Command output, indented under what you typed. */
  const show = (text: string) => screen.print(clean(text).split("\n").flatMap((line) => screen.wrap(line, 2)).map((line) => `  ${line}`).join("\n"));
  const banner = () => screen.print(welcome({ project: repo, lead: settings.planner, workers: settings.workers, test }, columns(), paint, color));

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
        log: (line) => screen.print(event(line, columns(), paint)),
        stopped: () => run.stop,
      });
    } finally {
      clearInterval(ticker);
      running = undefined;
    }
    screen.print(summary(state, columns(), paint, color, Date.now() - run.since));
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
        return show(`${COMMANDS.map((c) => `/${c.name.padEnd(8)} ${c.hint}`).join("\n")}\n\n${KEYS}`);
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
        return screen.print(summary(running?.state ?? lastRun(), columns(), paint, color));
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
        return show((await git(repo, "diff", "--stat", `${state.base}..${state.branch}`)) || "No changes.");
      }
      case "take": {
        if (running) return say("Wait for the run to finish.");
        const state = lastRun();
        const merged = await tryGit(repo, "merge", "--ff-only", state.branch);
        if (merged.code === 0) return screen.print(note(columns(), paint, `Merged ${state.branch}. Nothing was pushed.`, "green"));
        return screen.print(problem(columns(), paint, `Git would not merge it:\n${(merged.stderr || merged.stdout).trim()}`));
      }
      case "config":
      case "models":
      case "model":
      case "skill":
      case "mcp": {
        const lines: string[] = [];
        await main([name, "--repo", repo, ...args], (text) => lines.push(text));
        settings = config();
        return show(lines.join("\n"));
      }
      default:
        return warn("Unknown command. /help lists them.");
    }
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
    if (!testDecided) {
      pendingGoal = text;
      return warn("How should I test the work? Type a command, or press Enter for no tests.");
    }
    startGoal(text);
  }

  screen.start();
  if (output.isTTY) screen.wipe();
  banner();
  await screen.closed;
  await work;
}
