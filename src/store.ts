import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { home } from "./config.ts";
import type { Call, RunState } from "./types.ts";

export const runsDir = () => join(home(), "runs");
export const runDir = (id: string) => join(runsDir(), id);
const statePath = (id: string) => join(runDir(id), "state.json");

/** Written to a temp file first, so `status` never reads half a file. */
export function saveState(state: RunState): void {
  mkdirSync(runDir(state.id), { recursive: true });
  const temp = `${statePath(state.id)}.tmp`;
  writeFileSync(temp, JSON.stringify(state, null, 2));
  try {
    renameSync(temp, statePath(state.id));
  } catch {
    // Windows refuses the swap while a reader holds the file.
    writeFileSync(statePath(state.id), JSON.stringify(state, null, 2));
  }
}

export const loadState = (id: string): RunState => JSON.parse(readFileSync(statePath(id), "utf8"));

export const ledgerPath = () => join(home(), "usage.jsonl");

/** One line per model call, kept even if a run's folder is removed. */
export function logCall(state: Pick<RunState, "repo" | "id">, call: Call): void {
  const line = { time: new Date().toISOString(), project: state.repo, run: state.id, task: call.task, role: call.role, model: call.model, ...call.usage, ok: call.ok, seconds: call.seconds };
  try {
    mkdirSync(home(), { recursive: true });
    appendFileSync(ledgerPath(), `${JSON.stringify(line)}\n`);
  } catch {
    // A log that cannot be written must not stop the run.
  }
}

export function allRuns(): RunState[] {
  if (!existsSync(runsDir())) return [];
  return readdirSync(runsDir())
    .sort()
    .flatMap((id) => {
      try {
        return [loadState(id)];
      } catch {
        return [];
      }
    });
}

export const samePath = (a: string, b: string) => {
  const clean = (p: string) => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p));
  return clean(a) === clean(b);
};

/** Newest run for a project. Run ids start with the time, so they sort. */
export function latestRun(repo: string): RunState | undefined {
  if (!existsSync(runsDir())) return undefined;
  for (const id of readdirSync(runsDir()).sort().reverse()) {
    if (!existsSync(statePath(id))) continue;
    const state = loadState(id);
    if (samePath(state.repo, repo)) return state;
  }
  return undefined;
}

export const newRunId = (now = new Date()) =>
  `${now.toISOString().replace(/[-:]/g, "").slice(0, 15)}-${Math.random().toString(36).slice(2, 6)}`;

/** Answers are files, so `kanmuru answer` works while a run is going. */
export function writeAnswer(runId: string, taskId: number, text: string): void {
  const dir = join(runDir(runId), "answers");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${taskId}.txt`), text);
}

export function takeAnswer(runId: string, taskId: number): string | undefined {
  const path = join(runDir(runId), "answers", `${taskId}.txt`);
  if (!existsSync(path)) return undefined;
  const text = readFileSync(path, "utf8");
  renameSync(path, `${path}.used`);
  return text;
}
