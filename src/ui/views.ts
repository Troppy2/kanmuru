/** How runs, tasks and events look. Pure functions, so they are easy to check. */
import { saved, scoreboard } from "../report.ts";
import { addUsage, noUsage, totalTokens, type Role, type RunState, type Task, type TaskStatus } from "../types.ts";
import { ICONS, type IconName } from "./icons.ts";
import { artWidth, drawArt, mascotFor } from "./mascots.ts";
import { bold, clean, fit, pad, width, wrap, type Paint, type Tone } from "./style.ts";
import { verb } from "./voice.ts";

/** Kanmuru's yellow, for the welcome box and the spinner. */
const ACCENT: [number, number, number] = [233, 180, 76];
const STARS = ["·", "✢", "✳", "✶", "✻", "✽", "✻", "✶", "✳", "✢"];

export const shortModel = (spec: string) => clean(spec.split(/[:/]/).at(-1)!).replace(/(-\d+b(-a\d+b)?|-free)$/i, "");
export const tokensOf = (state: RunState) => totalTokens(state.calls.reduce((sum, c) => addUsage(sum, c.usage), noUsage()));
export const thousands = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
export const clock = (ms: number) => {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
};

/** A model's name in its creature's color. */
const named = (paint: Paint, model: string, room = 40) => paint(mascotFor(model).rgb, fit(shortModel(model), room), true);

const centered = (text: string, room: number) => `${" ".repeat(Math.max(0, Math.floor((room - width(text)) / 2)))}${text}`;

/** A long path is cut at the front: the end is the part you know it by. */
const tail = (text: string, room: number) => (text.length <= room ? text : `…${text.slice(1 - room)}`);

export interface Welcome {
  project: string;
  lead: string;
  workers: string[];
  reviewer: string;
  effort?: Partial<Record<"lead" | "workers" | "reviewer", string>>;
  test?: string;
  setup?: string;
}

interface Hire {
  model: string;
  jobs: string;
  level: string;
}

/** One entry per model, listing every job it has. */
function crewOf(info: Welcome): Hire[] {
  const crew = new Map<string, { jobs: Set<string>; levels: Set<string> }>();
  const hire = (model: string, job: string, level?: string) => {
    const hired = crew.get(model) ?? { jobs: new Set<string>(), levels: new Set<string>() };
    hired.jobs.add(job);
    if (level) hired.levels.add(level);
    crew.set(model, hired);
  };
  hire(info.lead, "boss", info.effort?.lead);
  for (const worker of info.workers) hire(worker, "typist", info.effort?.workers);
  hire(info.reviewer, "critic", info.effort?.reviewer);
  return [...crew].map(([model, { jobs, levels }]) => ({
    model,
    jobs: [...jobs].join(" + "),
    level: levels.size ? `${[...levels].join("/")} effort` : "",
  }));
}

/** Creatures standing on the same floor with their names under them, or a list when narrow. */
function lineup(crew: Hire[], room: number, paint: Paint, color: boolean): string[] {
  const cell = Math.min(23, Math.floor(room / crew.length));
  if (cell < 19) {
    return crew.map((h) => `${named(paint, h.model, room - 2)}  ${paint("gray", fit([h.jobs, h.level].filter(Boolean).join(", "), Math.max(1, room - shortModel(h.model).length - 2)))}`);
  }
  const art = crew.map((h) => {
    const { art, rgb } = mascotFor(h.model);
    const left = " ".repeat(Math.max(0, Math.floor((16 - artWidth(art)) / 2)));
    return drawArt(art, color, false, rgb).map((line) => `${left}${line}`);
  });
  const tall = Math.max(...art.map((a) => a.length));
  const row = (parts: string[]) => parts.map((p) => pad(p, cell)).join("").trimEnd();
  const lines: string[] = [];
  for (let y = 0; y < tall; y++) lines.push(row(art.map((a) => a[y - (tall - a.length)] ?? "")));
  lines.push(row(crew.map((h) => named(paint, h.model, cell - 1))));
  lines.push(row(crew.map((h) => paint("gray", fit(h.jobs, cell - 1)))));
  if (crew.some((h) => h.level)) lines.push(row(crew.map((h) => paint("gray", fit(h.level, cell - 1)))));
  return lines;
}

/** The box you see on arrival: you, the mascot and the crew. */
export function welcome(info: Welcome, columns: number, paint: Paint, color: boolean): string {
  const size = Math.max(30, columns);
  const wide = size >= 90;
  const left = wide ? 30 : size - 4;
  const right = wide ? size - left - 7 : left;
  const art = drawArt("kanmuru", color).map((line) => `${" ".repeat(Math.floor((left - artWidth("kanmuru")) / 2))}${line}`);
  const hello = ["", centered(bold(color, "Welcome back!"), left), "", ...art, "", centered(paint("gray", tail(clean(info.project), left)), left)];
  const crew = [
    paint(ACCENT, "Your crew", true),
    ...lineup(crewOf(info), right, paint, color),
    paint("gray", "─".repeat(right)),
    ...(info.test ? [fit(`checks with ${clean(info.test)}`, right)] : []),
    // A project can bring its own command, so show it before anything runs.
    ...(info.setup ? [fit(`sets up with ${clean(info.setup)}`, right)] : []),
    paint("gray", fit("/model swaps a critter, /effort sets how hard they think", right)),
  ];

  const edge = (text: string) => paint(ACCENT, text);
  const title = ` Kanmuru · ${fit("the boss plans, the critters type.", size - 16)} `;
  const top = `${edge("╭─")}${paint(ACCENT, title, true)}${edge(`${"─".repeat(Math.max(0, size - 3 - width(title)))}╮`)}`;
  const inside = (text: string, room: number) => pad(text, room);
  const rows = wide
    ? Array.from({ length: Math.max(hello.length, crew.length) }, (_, i) => `${edge("│")} ${inside(hello[i] ?? "", left)} ${edge("│")} ${inside(crew[i] ?? "", right)} ${edge("│")}`)
    : [...hello, "", ...crew].map((text) => `${edge("│")} ${inside(text, left)} ${edge("│")}`);
  return [top, ...rows, edge(`╰${"─".repeat(size - 2)}╯`)].join("\n");
}

/** Who is busy right now. */
export interface Busy {
  role: Role;
  model: string;
  task?: number;
  since: number;
}

export interface Stage {
  busy: Busy[];
  tasks: Task[];
  elapsed: number;
  frame: number;
  /** Time, tokens and how to stop. */
  facts: string;
}

const BOXES: Record<TaskStatus, [string, Tone]> = {
  queued: ["☐", "gray"],
  working: ["▸", "amber"],
  done: ["☒", "green"],
  waiting: ["?", "amber"],
  failed: ["✗", "red"],
};

/** The live part above the input: one spinner line and the checklist. */
export function stage(s: Stage, columns: number, paint: Paint): string[] {
  const lead = s.busy.find((b) => b.role === "work") ?? s.busy[0];
  const word = lead ? verb(lead.role, s.elapsed) : "Shuffling";
  const star = STARS[s.frame % STARS.length];
  const head = `${paint(ACCENT, star, true)} ${paint(ACCENT, `${word}…`)} ${paint("gray", fit(`(${s.facts})`, Math.max(1, columns - word.length - 5)))}`;
  const under = (i: number) => (i ? "     " : `  ${paint("gray", "⎿")}  `);
  if (!s.tasks.length) {
    const what = lead ? `${shortModel(lead.model)} is on the plan` : "getting ready";
    return [head, `${under(0)}${paint("gray", fit(what, columns - 6))}`];
  }
  // Keep the unfinished part in view when the list is long.
  const room = 6;
  const open = s.tasks.findIndex((t) => t.status !== "done");
  const first = Math.max(0, Math.min(open < 0 ? s.tasks.length : open, s.tasks.length - room));
  const rows = s.tasks.slice(first, first + room).map((t, i) => {
    const [box, tone] = BOXES[t.status];
    const who = t.status === "working" ? shortModel(t.model) : "";
    const title = fit(clean(t.title), Math.max(8, columns - 10 - (who ? who.length + 2 : 0)));
    const line = t.status === "done" ? paint("gray", title) : bold(t.status === "working", title);
    return `${under(i)}${paint(tone, box, true)} ${line}${who ? `  ${named(paint, t.model)}` : ""}`;
  });
  const hidden = s.tasks.length - rows.length;
  return [head, ...rows, ...(hidden > 0 ? [`     ${paint("gray", `and ${hidden} more`)}`] : [])];
}

/** A marked line, with any detail hanging under it. */
function block(columns: number, paint: Paint, icon: IconName, title: string, detail?: string): string {
  const [glyph, tone] = ICONS[icon];
  const head = wrap(clean(title), columns - 4).map((line, i) => `${i ? " " : paint(tone, glyph, true)} ${line}`);
  const under = detail
    ? wrap(clean(detail).trim(), columns - 7)
        .slice(0, 8)
        .map((line, i) => `  ${paint("gray", `${i ? "   " : "⎿  "}${line}`)}`)
    : [];
  return ["", ...head, ...under].join("\n");
}

/** What you typed. */
export const said = (columns: number, paint: Paint, text: string) =>
  `\n${wrap(clean(text), columns - 4)
    .map((line, i) => paint("gray", `${i ? " " : ">"} ${line}`))
    .join("\n")}`;

/** What a command answered, or a marked line when it is news. */
export function note(columns: number, paint: Paint, text: string, icon?: IconName): string {
  if (icon) return block(columns, paint, icon, text);
  return wrap(clean(text), columns - 6)
    .map((line, i) => `  ${i ? "  " : paint("gray", "⎿ ")} ${line}`.trimEnd())
    .join("\n");
}

export const problem = (columns: number, paint: Paint, text: string) => block(columns, paint, "fail", text);

/** One line of the run's log, told as it happens. An empty result prints nothing. */
export function event(line: string, columns: number, paint: Paint, task: (id: number) => Pick<Task, "model" | "title"> | undefined): string {
  const tell = (icon: IconName, title: string, detail?: string) => block(columns, paint, icon, title, detail);
  const about = (id: string) => {
    const found = task(Number(id));
    return found ? `${shortModel(found.model)} · ${found.title}` : `#${id}`;
  };
  const quiet = (text: string) => `  ${paint("gray", `⎿  ${fit(clean(text), columns - 7)}`)}`;
  let m: RegExpMatchArray | null;
  if ((m = line.match(/^planning with (.*)/))) return tell("plan", `${shortModel(m[1])} is putting on the thinking cap`);
  if ((m = line.match(/^reading your open GitHub issues/))) return tell("look", "Peeking at your GitHub issues");
  // The checklist by the spinner already lists the plan.
  if ((m = line.match(/^planned (\d+): /))) return m[1] === "1" ? quiet("got a plan, here we go") : "";
  if ((m = line.match(/^task (\d+) on (\S+): (.*)/s))) return tell("start", `${shortModel(m[2])} yoinked #${m[1]}`, m[3]);
  if ((m = line.match(/^task (\d+) done$/))) return tell("done", about(m[1]), "Reviewed and merged");
  if ((m = line.match(/^task (\d+) failed: (.*)/s))) return tell("fail", about(m[1]), `Welp, it fell over: ${m[2]}`);
  if ((m = line.match(/^task (\d+) is waiting for you: (.*)/s))) return tell("ask", `Psst, #${m[1]} needs you`, m[2]);
  if ((m = line.match(/^task (\d+) asks the lead: (.*)/s))) return tell("hand", `#${m[1]} raised a paw`, m[2]);
  if ((m = line.match(/^task (\d+) -> task (\d+): (.*)/s))) return tell("chat", `#${m[1]} whispered to #${m[2]}`, m[3]);
  if ((m = line.match(/^task (\d+) not accepted: (.*)/s))) return tell("bounce", about(m[1]), `Sent back: ${m[2]}`);
  if ((m = line.match(/^task (\d+) moves up to (.*)/))) return tell("up", `Calling in ${shortModel(m[2])} for #${m[1]}`);
  if ((m = line.match(/^stopped: (.*)/s))) return tell("stop", "Screeching to a halt", m[1]);
  return quiet(line);
}

function table(state: RunState, columns: number, paint: Paint): string[] {
  if (!state.calls.length) return [];
  return ["", ...scoreboard(state).split("\n\n")[0].split("\n").map((line) => `  ${paint("gray", fit(line, columns - 3))}`)];
}

/** `listAll` shows finished tasks too, for when you ask how things stand. */
export function summary(state: RunState, columns: number, paint: Paint, ms?: number, listAll = false): string {
  const spent = [ms === undefined ? "" : clock(ms), `${thousands(tokensOf(state))} tokens`].filter(Boolean);
  if (state.answer) {
    const boss = state.calls.find((c) => c.role === "plan")?.model;
    const lines = wrap(clean(state.answer), columns - 3).map((line) => `  ${line}`);
    const title = `${paint("blue", "●", true)} ${boss ? named(paint, boss) : "the boss"} says ${paint("gray", `(${spent.join(" · ")})`)}`;
    return ["", title, ...lines, ...table(state, columns, paint)].join("\n");
  }
  const done = state.tasks.filter((t) => t.status === "done").length;
  const cost = state.calls.reduce((sum, c) => sum + c.usage.costUsd, 0);
  const good = state.status === "finished" && done === state.tasks.length;
  const title = good ? "Nailed it." : state.status === "stopped" ? "Stopped." : state.status === "finished" ? "Almost. Needs you." : "Still zooming.";
  const totals = [`${done} of ${state.tasks.length} done`, ...spent, `$${cost.toFixed(3)}`, `saved $${Math.max(0, saved(state).usd).toFixed(3)}`];
  const out = [block(columns, paint, good ? "done" : state.status === "running" ? "plan" : "ask", title, totals.join(" · "))];
  if (state.stopReason) out.push(paint("gray", `     ${fit(clean(state.stopReason), columns - 6)}`));
  if (!good || listAll) {
    for (const t of state.tasks) {
      const [box, tone] = BOXES[t.status];
      out.push(`     ${paint(tone, box, true)} ${fit(`${t.id}. ${clean(t.title)}`, columns - 8)}`);
      const detail = t.status === "waiting" || t.status === "failed" ? t.question : "";
      if (detail) out.push(...wrap(clean(detail).trim().slice(0, 600), columns - 10).slice(0, 8).map((line) => `       ${paint("gray", line)}`));
    }
  }
  out.push(...table(state, columns, paint));
  if (state.tasks.some((t) => t.status === "waiting" || t.status === "failed")) {
    out.push("", `  ${paint("amber", "Reply with /answer <task> your answer")}`);
  } else if (done) {
    out.push("", paint("gray", `  It's on branch ${state.branch}. Nothing got pushed.`), `  ${paint("blue", "/diff")} to peek, ${paint("blue", "/take")} to merge it in.`);
  }
  return out.join("\n");
}
