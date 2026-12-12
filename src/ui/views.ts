/** How runs, tasks and events look. Pure functions, so they are easy to check. */
import { saved, scoreboard } from "../report.ts";
import { addUsage, noUsage, totalTokens, type RunState, type Task, type TaskStatus } from "../types.ts";
import { bold, clean, fit, gradient, pad, width, wrap, type Paint, type Tone } from "./style.ts";

const LOGO = ["█▄▀ ▄▀█ █▄ █ █▀▄▀█ █ █ █▀█ █ █", "█ █ █▀█ █ ▀█ █ ▀ █ █▄█ █▀▄ █▄█"];
export const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const MARKS: Record<TaskStatus, [string, Tone]> = {
  queued: ["○", "gray"],
  working: ["◐", "blue"],
  done: ["✓", "green"],
  waiting: ["?", "amber"],
  failed: ["✗", "red"],
};

export const shortModel = (spec: string) => clean(spec.split(/[:/]/).at(-1)!);
export const tokensOf = (state: RunState) => totalTokens(state.calls.reduce((sum, c) => addUsage(sum, c.usage), noUsage()));
export const thousands = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
export const clock = (ms: number) => {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
};

export interface Welcome {
  project: string;
  lead: string;
  workers: string[];
  test?: string;
  setup?: string;
}

export function welcome(info: Welcome, columns: number, paint: Paint, color: boolean): string {
  const size = Math.max(30, Math.min(columns - 1, 76));
  const inner = size - 6;
  const row = (label: string, value: string) => `${paint("gray", pad(label, 9))}${fit(clean(value), inner - 9)}`;
  const logo = inner >= width(LOGO[0]) ? LOGO.map((line) => gradient(paint, line)) : [gradient(paint, "ϟ Kanmuru")];
  const body = [
    ...logo,
    "",
    `${paint("blue", "ϟ", true)} ${bold(color, fit("godspeed", inner - 2))}`,
    paint("gray", fit("Claude leads. Small models do the work.", inner)),
    "",
    row("project", info.project),
    row("lead", info.lead),
    row("workers", info.workers.map(shortModel).join(", ")),
    row("test", info.test ?? "asked on your first goal"),
    // A project can bring its own command, so show it before anything runs.
    ...(info.setup ? [row("setup", info.setup)] : []),
  ];
  const rule = "─".repeat(size - 2);
  const side = paint("blue", "│");
  return [paint("blue", `╭${rule}╮`), ...body.map((line) => `${side}  ${pad(line, inner)}  ${side}`), paint("blue", `╰${rule}╯`)].join("\n");
}

/** A headline with an optional detail hanging under it. */
function block(columns: number, paint: Paint, tone: Tone, mark: string, title: string, detail?: string): string {
  const head = wrap(clean(title), columns - 5).map((line, i) => (i ? `  ${line}` : `${paint(tone, mark, true)} ${line}`));
  const tail = detail
    ? wrap(clean(detail).trim(), columns - 7)
        .slice(0, 8)
        .map((line, i) => `  ${paint("gray", i ? " " : "⎿")}  ${paint("gray", line)}`)
    : [];
  return [...head, ...tail].join("\n");
}

export const said = (columns: number, paint: Paint, text: string) =>
  `\n${wrap(clean(text), columns - 5)
    .map((line, i) => `${i ? " " : paint("blue", "❯", true)} ${paint("gray", line)}`)
    .join("\n")}`;

export const note = (columns: number, paint: Paint, text: string, tone: Tone = "gray") => block(columns, paint, tone, "●", text);
export const problem = (columns: number, paint: Paint, text: string) => block(columns, paint, "red", "✗", text);

/** One line of the run's log, as it happens. */
export function event(line: string, columns: number, paint: Paint): string {
  const show = (tone: Tone, mark: string, title: string, detail?: string) => block(columns, paint, tone, mark, title, detail);
  let m: RegExpMatchArray | null;
  if ((m = line.match(/^planning with (.*)/))) return `\n${show("blue", "●", `Planning with ${shortModel(m[1])}`)}`;
  if ((m = line.match(/^planned (\d+): (.*)/s))) return `  ${paint("gray", m[1] === "1" ? "⎿" : " ")}  ${paint("gray", `${m[1]}. ${fit(clean(m[2]), columns - 10)}`)}`;
  if ((m = line.match(/^task (\d+) on (\S+): (.*)/s))) return `\n${show("blue", "●", `Task ${m[1]}: ${m[3]}`, `on ${shortModel(m[2])}`)}`;
  if ((m = line.match(/^task (\d+) done$/))) return show("green", "✓", `Task ${m[1]} done`);
  if ((m = line.match(/^task (\d+) failed: (.*)/s))) return show("red", "✗", `Task ${m[1]} failed`, m[2]);
  if ((m = line.match(/^task (\d+) is waiting for you: (.*)/s))) return show("amber", "?", `Task ${m[1]} needs you`, m[2]);
  if ((m = line.match(/^task (\d+) asks the lead: (.*)/s))) return show("violet", "↑", `Task ${m[1]} asks the lead`, m[2]);
  if ((m = line.match(/^task (\d+) -> task (\d+): (.*)/s))) return show("violet", "⇄", `Task ${m[1]} tells task ${m[2]}`, m[3]);
  if ((m = line.match(/^task (\d+) not accepted: (.*)/s))) return show("amber", "↻", `Task ${m[1]} is going again`, m[2]);
  if ((m = line.match(/^task (\d+) moves up to (.*)/))) return show("violet", "↑", `Task ${m[1]} moves up to ${shortModel(m[2])}`);
  if ((m = line.match(/^stopped: (.*)/s))) return show("red", "■", "Stopped", m[1]);
  return `  ${paint("gray", "⎿")}  ${paint("gray", fit(clean(line), columns - 7))}`;
}

/** The live checklist above the input. */
export function taskRows(tasks: Task[], columns: number, paint: Paint, max = 8): string[] {
  // Keep the ones in progress on screen when there are too many.
  const from = Math.max(0, Math.min(tasks.length - max, tasks.findIndex((t) => t.status === "working")));
  const rows = tasks.slice(from, from + max).map((t) => {
    const [mark, tone] = MARKS[t.status];
    const model = columns > 60 ? shortModel(t.model) : "";
    const room = columns - 10 - (model ? width(model) + 2 : 0);
    const title = fit(`${t.id}. ${clean(t.title)}`, room);
    const text = t.status === "queued" || t.status === "done" ? paint("gray", title) : title;
    return `   ${paint(tone, mark, true)} ${model ? pad(text, room) : text}${model ? `  ${paint("gray", model)}` : ""}`;
  });
  if (tasks.length > max) rows.push(paint("gray", `     and ${tasks.length - max} more`));
  return rows;
}

export function summary(state: RunState, columns: number, paint: Paint, color: boolean, ms?: number): string {
  if (state.answer) {
    const spent = [ms === undefined ? "" : clock(ms), `${thousands(tokensOf(state))} tokens`].filter(Boolean).join(" · ");
    const lines = wrap(clean(state.answer), columns - 3).map((line) => `  ${line}`);
    const table = state.calls.length ? ["", ...scoreboard(state).split("\n\n")[0].split("\n").map((line) => `  ${paint("gray", fit(line, columns - 3))}`)] : [];
    return ["", `${paint("blue", "●", true)} ${bold(color, "Answer")}  ${paint("gray", spent)}`, ...lines, ...table].join("\n");
  }
  const done = state.tasks.filter((t) => t.status === "done").length;
  const cost = state.calls.reduce((sum, c) => sum + c.usage.costUsd, 0);
  const good = state.status === "finished" && done === state.tasks.length;
  const totals = [`${done}/${state.tasks.length} tasks`, ms === undefined ? "" : clock(ms), `${thousands(tokensOf(state))} tokens`, `$${cost.toFixed(3)} list price`, `saved $${Math.max(0, saved(state).usd).toFixed(3)}`];
  const title = good ? "Done" : state.status === "stopped" ? "Stopped" : state.status === "finished" ? "Needs a look" : "Running";
  const tone: Tone = good ? "green" : title === "Running" ? "blue" : "amber";
  const out = [
    "",
    paint("gray", "─".repeat(Math.min(columns - 1, 76))),
    `${paint(tone, "●", true)} ${bold(color, title)}  ${paint("gray", fit(totals.filter(Boolean).join(" · "), columns - 18))}`,
  ];
  if (state.stopReason) out.push(paint("gray", `  ${fit(clean(state.stopReason), columns - 4)}`));
  for (const t of state.tasks) {
    const [mark, markTone] = MARKS[t.status];
    out.push(`  ${paint(markTone, mark, true)} ${fit(`${t.id}. ${clean(t.title)}`, columns - 6)}`);
    const detail = t.status === "waiting" || t.status === "failed" ? t.question : t.status === "done" ? t.note : "";
    if (detail) {
      const lines = wrap(clean(detail).trim().slice(0, 600), columns - 8);
      out.push(...lines.slice(0, t.status === "done" ? 2 : 8).map((line) => `      ${paint("gray", line)}`));
    }
  }
  if (state.calls.length) {
    const table = scoreboard(state).split("\n\n")[0].split("\n");
    out.push("", ...table.map((line) => `  ${paint("gray", fit(line, columns - 3))}`));
  }
  if (state.tasks.some((t) => t.status === "waiting" || t.status === "failed")) {
    out.push("", `  ${paint("amber", "Reply with /answer <task> your answer")}`);
  } else if (done) {
    out.push("", paint("gray", `  On branch ${state.branch}. Nothing was pushed.`), `  ${paint("blue", "/diff")} to look, ${paint("blue", "/take")} to merge it into your branch.`);
  }
  return out.join("\n");
}
