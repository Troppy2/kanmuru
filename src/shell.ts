import { clearLine, createInterface, cursorTo } from "node:readline";
import { adapters as realAdapters, main } from "./cli.ts";
import { loadConfig, type Config } from "./config.ts";
import { git, tryGit } from "./git.ts";
import { killAll } from "./proc.ts";
import { report } from "./report.ts";
import { createRun, execute } from "./runner.ts";
import { latestRun, saveState, writeAnswer } from "./store.ts";
import { addUsage, noUsage, totalTokens, type Adapter, type RunState } from "./types.ts";

export interface ShellOptions {
  repo: string;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream & { isTTY?: boolean };
  /** Replaced in tests. */
  config?: () => Config;
  adapters?: (config: Config, runId: string) => Record<string, Adapter>;
}

const HELP = `Type what you want done, then press Enter.

  /status               what each task is doing
  /answer <task> ...    reply to a task that is waiting
  /stop                 stop the run (also Ctrl+C)
  /resume               carry on the last run
  /diff                 files the last run changed
  /take                 merge the last run into your branch
  /report               the last run's report
  /test <command>       how to check the work (/notest to skip)
  /setup <command>      run once in each copy, such as npm ci
  /models  /model add|remove <adapter:model>
  /skill list|hide|show|pin|unpin <name>
  /mcp add|remove <name> ...
  /config  /exit`;

const ESC = String.fromCharCode(27);

/** "a \"b c\"" -> ["a", "b c"] */
export const splitArgs = (line: string): string[] =>
  [...line.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);

export async function shell(options: ShellOptions): Promise<void> {
  const { repo } = options;
  const out = options.output ?? process.stdout;
  const config = options.config ?? (() => loadConfig(repo));
  const makeAdapters = options.adapters ?? realAdapters;
  const color = Boolean(out.isTTY) && !process.env.NO_COLOR;
  const paint = (code: number, text: string) => (color ? `${ESC}[${code}m${text}${ESC}[0m` : text);

  let test = config().test;
  let setup = config().setup;
  let testDecided = Boolean(test);
  /** A goal waiting for the answer to "how do I test this?" */
  let pendingGoal: string | undefined;
  let running: { state?: RunState; stop?: string } | undefined;
  let closed = false;

  const rl = createInterface({ input: options.input ?? process.stdin, output: out, terminal: Boolean(out.isTTY) });

  const label = () => {
    const state = running?.state;
    if (!state) return paint(36, "> ");
    const done = state.tasks.filter((t) => t.status === "done").length;
    const tokens = totalTokens(state.calls.reduce((sum, c) => addUsage(sum, c.usage), noUsage()));
    const what = state.tasks.length ? `${done}/${state.tasks.length} done` : "planning";
    return paint(90, `[${what}, ${(tokens / 1000).toFixed(1)}k tokens] `) + paint(36, "> ");
  };
  const prompt = () => {
    if (closed) return;
    rl.setPrompt(label());
    rl.prompt(true);
  };
  /** Writes above the prompt without losing what you are typing. */
  const print = (text: string) => {
    if (out.isTTY) {
      cursorTo(out, 0);
      clearLine(out, 0);
    }
    out.write(`${text}\n`);
    prompt();
  };
  const tint = (line: string) => {
    if (/ done$/.test(line)) return paint(32, line);
    if (/ failed|^stopped/.test(line)) return paint(31, line);
    if (/waiting for you|not accepted|could not/.test(line)) return paint(33, line);
    return line;
  };

  async function drive(state: RunState): Promise<void> {
    const run = running!;
    run.state = state;
    const used = { ...config(), ...state.commands };
    const ticker = out.isTTY ? setInterval(prompt, 2000) : undefined;
    try {
      await execute(state, {
        config: used,
        adapters: makeAdapters(used, state.id),
        log: (line) => print(tint(line)),
        stopped: () => run.stop,
      });
    } finally {
      clearInterval(ticker);
      running = undefined;
    }
    print(`\n${report(state)}`);
    const waiting = state.tasks.some((t) => t.status === "waiting" || t.status === "failed");
    if (waiting) print(paint(33, "Reply with /answer <task> your answer"));
    else if (state.tasks.some((t) => t.status === "done")) print(paint(90, "/diff to look, /take to merge it into your branch."));
  }

  /** Only one run at a time. Errors are shown, never thrown at the prompt. */
  function launch(open: () => Promise<RunState>): void {
    running = {};
    open()
      .then(drive)
      .catch((error: Error) => {
        running = undefined;
        print(paint(31, error.message));
      });
  }

  function startGoal(goal: string): void {
    launch(async () => {
      const dirty = await tryGit(repo, "status", "--porcelain");
      if (dirty.stdout.trim()) print(paint(33, "Uncommitted changes are not included: workers start from your last commit."));
      const state = await createRun(repo, goal);
      state.commands = { test, setup };
      saveState(state);
      print(paint(90, `Lead: ${config().planner}. Workers: ${config().workers.join(", ")}.`));
      return state;
    });
  }

  function lastRun(): RunState {
    const state = latestRun(repo);
    if (!state) throw new Error("There is no run for this project yet.");
    return state;
  }

  function stop(): void {
    if (!running) return print("Nothing is running.");
    running.stop = "you stopped it";
    print(paint(33, "Stopping..."));
    killAll();
  }

  async function command(line: string): Promise<void> {
    const [name, ...args] = splitArgs(line.slice(1));
    const rest = line.slice(1 + (name?.length ?? 0)).trim();
    switch (name) {
      case "help":
        return print(HELP);
      case "exit":
      case "quit":
        if (running) stop();
        return rl.close();
      case "stop":
        return stop();
      case "test":
        if (rest) [test, testDecided] = [rest, true];
        return print(`Test command: ${test ?? "none"}`);
      case "notest":
        [test, testDecided] = [undefined, true];
        return print("No tests: the review is the only check.");
      case "setup":
        if (rest) setup = rest;
        return print(`Setup command: ${setup ?? "none"}`);
      case "resume": {
        if (running) return print("A run is already going.");
        const state = lastRun();
        return launch(async () => state);
      }
      case "answer": {
        const id = Number(args[0]);
        const text = rest.slice(args[0]?.length ?? 0).trim();
        const state = running?.state ?? lastRun();
        if (!state.tasks.some((t) => t.id === id) || !text) return print("Use: /answer <task> your answer");
        writeAnswer(state.id, id, text);
        if (running) return print("Sent.");
        return launch(async () => state);
      }
      case "diff": {
        const state = lastRun();
        return print((await git(repo, "diff", "--stat", `${state.base}..${state.branch}`)) || "No changes.");
      }
      case "take": {
        if (running) return print("Wait for the run to finish.");
        const state = lastRun();
        const merged = await tryGit(repo, "merge", "--ff-only", state.branch);
        if (merged.code === 0) return print(paint(32, `Merged ${state.branch}. Nothing was pushed.`));
        return print(paint(31, `Git would not merge it:\n${(merged.stderr || merged.stdout).trim()}`));
      }
      case "status":
      case "report":
      case "config":
      case "models":
      case "model":
      case "skill":
      case "mcp":
        return main([name, "--repo", repo, ...args]);
      default:
        return print("Unknown command. /help lists them.");
    }
  }

  async function handle(line: string): Promise<void> {
    const text = line.trim();
    if (pendingGoal !== undefined) {
      const goal = pendingGoal;
      pendingGoal = undefined;
      [test, testDecided] = [text || undefined, true];
      return startGoal(goal);
    }
    if (!text) return prompt();
    if (text.startsWith("/")) {
      await command(text);
      return prompt();
    }
    if (running) return print("A run is going. Use /status, /answer or /stop.");
    if (!testDecided) {
      pendingGoal = text;
      return print(paint(33, "How should I test the work? Type a command, or press Enter for no tests."));
    }
    startGoal(text);
  }

  const settings = config();
  print(
    [
      paint(1, "Kanmuru"),
      paint(90, `project  ${repo}`),
      paint(90, `lead     ${settings.planner}`),
      paint(90, `workers  ${settings.workers.join(", ")}`),
      paint(90, `test     ${test ?? "not set"}`),
      "",
      "Type what you want done. /help for commands.",
    ].join("\n"),
  );

  rl.on("line", (line) => void handle(line).catch((error: Error) => print(paint(31, error.message))));
  rl.on("SIGINT", () => (running ? stop() : rl.close()));
  await new Promise<void>((resolve) =>
    rl.once("close", () => {
      closed = true;
      resolve();
    }),
  );
}
