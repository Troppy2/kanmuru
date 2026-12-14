/** How runs, tasks and events look. Pure functions, so they are easy to check. */
import { saved, scoreboard } from "../report.ts";
import { addUsage, noUsage, totalTokens, type Role, type RunState, type Task, type TaskStatus } from "../types.ts";
import { ICONS, type IconName } from "./icons.ts";
import { artWidth, drawArt, drawPixels, mascotFor } from "./mascots.ts";
import { bold, clean, fit, pad, shimmer, width, wrap, type Paint, type Tone } from "./style.ts";
import { verb } from "./voice.ts";

/** Kanmuru's yellow. */
const ACCENT: [number, number, number] = [233, 180, 76];
/** Kanmuru's loader: a bolt at full tilt, flickering, with speed lines streaming off it. */
export function zoom(frame: number, color: boolean): string[] {
  const bolt = ["..zz", ".zz.", "..zz", ".z.."];
  const rows = bolt.map((tip, y) => {
    // The lines drift backwards, so the bolt looks like it is going forwards.
    const lines = Array.from({ length: 7 }, (_, x) => (y && (x + frame * 2 + y * 3) % 7 < 3 ? (y === 2 ? "a" : "f") : "."));
    return lines.join("") + (frame % 2 ? tip.replaceAll("z", "y") : tip);
  });
  return drawPixels(rows, color);
}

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
  /** A setup command the project's file proposes, not yet accepted. */
  suggests?: string;
  /** False when the project has no .kanmuru folder yet. */
  folder?: boolean;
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

/** A long model name goes on two lines, broken at a dash. */
function twoLines(name: string, room: number): [string, string] {
  if (name.length <= room) return [name, ""];
  const at = name.lastIndexOf("-", room);
  return at > 0 ? [name.slice(0, at), fit(name.slice(at + 1), room)] : [fit(name, room), ""];
}

/** The mascot and every model standing on floors, as many rows as the width needs. */
function lineup(crew: Hire[], room: number, paint: Paint, color: boolean, beat?: number): string[] {
  const narrowest = 18;
  const seats = [undefined, ...crew];
  const fitting = Math.floor(room / narrowest);
  if (fitting < 3) {
    return [
      ...drawArt("kanmuru", color),
      "",
      ...crew.map((h) => `${named(paint, h.model, room - 2)}  ${paint("gray", fit([h.jobs, h.level].filter(Boolean).join(", "), Math.max(1, room - shortModel(h.model).length - 2)))}`),
    ];
  }
  // Rows of about the same length, so nobody stands alone.
  const perRow = Math.ceil(seats.length / Math.ceil(seats.length / fitting));
  const cell = Math.min(22, Math.floor(room / perRow));
  // Everyone hops on their own count, so they never jump as one.
  const hop = (seat: number) => beat !== undefined && (beat + seat * 5) % 16 < 2;
  const mascot = beat !== undefined
    ? beat % 23 === 22
      ? "kanmuru-blink"
      : beat % 12 < 4
      ? "kanmuru-perked"
      : "kanmuru"
    : "kanmuru";
  const middle = (part: string) => pad(centered(part, cell), cell);
  const lines: string[] = [];
  for (let first = 0; first < seats.length; first += perRow) {
    const row = seats.slice(first, first + perRow);
    const margin = " ".repeat(Math.max(0, Math.floor((room - cell * row.length) / 2)));
    const art = row.map((h, i) => {
      const who = h ? mascotFor(h.model) : undefined;
      const name = who?.art ?? mascot;
      const left = " ".repeat(Math.max(0, Math.floor((cell - artWidth(name)) / 2)));
      return drawArt(name, color, hop(first + i), who?.rgb).map((line) => `${left}${line}`);
    });
    const tall = Math.max(...art.map((a) => a.length));
    const out = (parts: string[]) => lines.push(`${margin}${parts.join("")}`.trimEnd());
    for (let y = 0; y < tall; y++) out(art.map((a) => pad(a[y - (tall - a.length)] ?? "", cell)));
    out([paint("gray", "▔".repeat(cell * row.length))]);
    const names = row.map((h) => (h ? twoLines(shortModel(h.model), cell - 1) : ["kanmuru", ""]));
    for (const n of [0, 1]) {
      if (!names.some((name) => name[n])) continue;
      out(row.map((h, i) => middle(paint(h ? mascotFor(h.model).rgb : ACCENT, names[i][n], true))));
    }
    out(row.map((h) => middle(paint("gray", fit(h?.jobs ?? "", cell - 1)))));
    if (row.some((h) => h?.level)) out(row.map((h) => middle(paint("gray", fit(h?.level ?? "", cell - 1)))));
  }
  return lines;
}

/**
 * What you see on arrival: who is on the team and where they are working.
 * `beat` counts up while the screen is live, which is what makes them move.
 */
export function welcome(info: Welcome, columns: number, paint: Paint, color: boolean, beat?: number): string {
  const size = Math.max(30, columns);
  const room = size - 4;
  const words = (text: string) => paint("gray", fit(text, room));
  const where = [
    words(tail(clean(info.project), room)),
    ...(info.test ? [words(`checks with ${clean(info.test)}`)] : []),
    // A project can bring its own command, so show it before anything runs.
    ...(info.setup ? [words(`sets up with ${clean(info.setup)}`)] : []),
    ...(info.suggests ? [words(`this project suggests /setup ${clean(info.suggests)}`)] : []),
    words("shift+tab changes mode, /help lists the rest"),
    words("/model swaps a critter, /effort sets how hard they think"),
    ...(info.folder === false ? [words("/init gives this project a .kanmuru folder")] : []),
  ];
  const edge = (text: string) => paint("blue", text);
  const title = ` ${fit("Kanmuru · the boss plans, the critters type.", size - 6)} `;
  const inside = (text: string) => `${edge("│")} ${pad(text, room)} ${edge("│")}`;
  return [
    `${edge("╭─")}${paint("blue", title, true)}${edge(`${"─".repeat(Math.max(0, size - 3 - width(title)))}╮`)}`,
    inside(""),
    ...lineup(crewOf(info), room, paint, color, beat).map(inside),
    edge(`├${"─".repeat(size - 2)}┤`),
    ...where.map(inside),
    edge(`╰${"─".repeat(size - 2)}╯`),
  ].join("\n");
}

/** Who is busy right now. */
export interface Busy {
  role: Role;
  model: string;
  task?: number;
  since: number;
  /** When it last made a sound. */
  heard?: number;
}

export interface Stage {
  busy: Busy[];
  tasks: Task[];
  elapsed: number;
  frame: number;
  /** Time, tokens and how to stop. */
  facts: string;
}

const MARKS: Record<TaskStatus, [string, Tone]> = {
  queued: ["·", "gray"],
  working: ["»", "amber"],
  done: ["✓", "green"],
  waiting: ["?", "amber"],
  failed: ["✗", "red"],
};

/** The live part above the input: the bolt, how far along, and the tasks. */
export function stage(s: Stage, columns: number, paint: Paint, color: boolean): string[] {
  const lead = s.busy.find((b) => b.role === "work") ?? s.busy[0];
  const word = `${lead ? verb(lead.role, s.elapsed) : "Shuffling"}…`;
  const done = s.tasks.filter((t) => t.status === "done").length;
  // One pip per task, up to a sensible width.
  const pips = Math.min(10, s.tasks.length);
  const full = pips ? Math.floor((done / s.tasks.length) * pips) : 0;
  const bar = pips ? `${"▰".repeat(full)}${"▱".repeat(pips - full)} ${done}/${s.tasks.length}` : "";
  const art = zoom(s.frame, color);
  const head = [
    `${art[0]}  ${shimmer(paint, ACCENT, word, s.frame, color)}${bar ? `  ${paint("green", bar)}` : ""}`,
    `${art[1]}  ${paint("gray", fit(s.facts, Math.max(1, columns - 13)))}`,
  ];
  const under = " ".repeat(13);
  if (!s.tasks.length) {
    const silent = lead?.heard ? Math.round((Date.now() - lead.heard) / 1000) : 0;
    const what = lead ? `${shortModel(lead.model)} is on it${silent >= 30 ? `, quiet ${silent}s (/skip to move on)` : ""}` : "getting ready";
    return [...head, `${under}${paint("gray", fit(what, columns - 14))}`];
  }
  // Keep the unfinished part in view when the list is long.
  const room = 6;
  const open = s.tasks.findIndex((t) => t.status !== "done");
  const first = Math.max(0, Math.min(open < 0 ? s.tasks.length : open, s.tasks.length - room));
  const rows = s.tasks.slice(first, first + room).map((t) => {
    const [mark, tone] = MARKS[t.status];
    const who = t.status === "working" ? shortModel(t.model) : "";
    const heard = t.status === "working" ? s.busy.find((b) => b.task === t.id)?.heard : undefined;
    const silent = heard ? Math.round((Date.now() - heard) / 1000) : 0;
    const quiet = silent >= 30 ? `quiet ${silent}s` : "";
    const title = fit(clean(t.title), Math.max(8, columns - 17 - (who ? who.length + 2 : 0) - (quiet ? quiet.length + 2 : 0)));
    const text = t.status === "done" ? paint("gray", title) : bold(t.status === "working", title);
    return `${under}${paint(tone, mark, true)} ${text}${who ? `  ${named(paint, t.model)}` : ""}${quiet ? `  ${paint("amber", quiet)}` : ""}`;
  });
  const hidden = s.tasks.length - rows.length;
  return [...head, ...rows, ...(hidden > 0 ? [`${under}${paint("gray", `and ${hidden} more`)}`] : [])];
}

/** A marked line, with any detail beside a bar under it. */
function block(columns: number, paint: Paint, icon: IconName, title: string, detail?: string): string {
  const [glyph, tone] = ICONS[icon];
  const head = wrap(clean(title), columns - 4).map((line, i) => `${i ? " " : paint(tone, glyph, true)} ${line}`);
  const under = detail
    ? wrap(clean(detail).trim(), columns - 5)
        .slice(0, 8)
        .map((line) => `${paint(tone, "│")} ${paint("gray", line)}`)
    : [];
  return ["", ...head, ...under].join("\n");
}

/** What you typed. */
export const said = (columns: number, paint: Paint, text: string) =>
  `\n${wrap(clean(text), columns - 4)
    .map((line, i) => `${i ? " " : paint(ACCENT, "ϟ", true)} ${bold(true, line)}`)
    .join("\n")}`;

/** What a command answered, or a marked line when it is news. */
export function note(columns: number, paint: Paint, text: string, icon?: IconName): string {
  if (icon) return block(columns, paint, icon, text);
  return wrap(clean(text), columns - 5)
    .map((line) => `${paint("gray", "┊")} ${line}`.trimEnd())
    .join("\n");
}

export const problem = (columns: number, paint: Paint, text: string) => block(columns, paint, "fail", text);

/** One line of the run's log, told as it happens. An empty result prints nothing. */
export function event(line: string, columns: number, paint: Paint, task: (id: number) => Pick<Task, "model" | "title"> | undefined): string {
  const tell = (icon: IconName, title: string, detail?: string) => block(columns, paint, icon, title, detail);
  const about = (id: string) => {
    const found = task(Number(id));
    return found ? `${shortModel(found.model)}: ${found.title}` : `#${id}`;
  };
  const quiet = (text: string) => `  ${paint("gray", fit(clean(text), columns - 4))}`;
  let m: RegExpMatchArray | null;
  if ((m = line.match(/^planning with (.*)/))) return tell("plan", `${shortModel(m[1])} is putting on the thinking cap`);
  if ((m = line.match(/^reading your open GitHub issues/))) return tell("look", "Peeking at your GitHub issues");
  if ((m = line.match(/^reading a copy of (.*)/))) return tell("look", "Reading a copy, not the real thing", m[1]);
  if ((m = line.match(/^loop round (\d+): /))) return tell("look", `Round ${m[1]} done. Are we there yet?`);
  if ((m = line.match(/^goal met: (.*)/s))) return tell("done", "Goal met", m[1]);
  if ((m = line.match(/^(\S+) went quiet, so (\S+) is stepping in/))) return tell("bounce", `${shortModel(m[1])} went quiet`, `${shortModel(m[2])} is stepping in`);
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
    const title = `${paint("blue", "◆", true)} ${boss ? named(paint, boss) : "the boss"} says  ${paint("gray", spent.join(", "))}`;
    return ["", title, ...lines, ...table(state, columns, paint)].join("\n");
  }
  const done = state.tasks.filter((t) => t.status === "done").length;
  const cost = state.calls.reduce((sum, c) => sum + c.usage.costUsd, 0);
  const good = state.status === "finished" && done === state.tasks.length;
  const title = good ? "Nailed it." : state.status === "stopped" ? "Stopped." : state.status === "finished" ? "Almost. Needs you." : "Still zooming.";
  const totals = [`${done} of ${state.tasks.length} done`, ...spent, `$${cost.toFixed(3)}`, `saved $${Math.max(0, saved(state).usd).toFixed(3)}`];
  const out = [block(columns, paint, good ? "done" : state.status === "running" ? "plan" : "ask", title, totals.join(", "))];
  if (state.stopReason) out.push(paint("gray", `     ${fit(clean(state.stopReason), columns - 6)}`));
  if (!good || listAll) {
    for (const t of state.tasks) {
      const [mark, tone] = MARKS[t.status];
      out.push(`     ${paint(tone, mark, true)} ${fit(`${t.id}. ${clean(t.title)}`, columns - 8)}`);
      const detail = t.status === "waiting" || t.status === "failed" ? t.question : "";
      if (detail) out.push(...wrap(clean(detail).trim().slice(0, 600), columns - 10).slice(0, 8).map((line) => `       ${paint("gray", line)}`));
    }
  }
  out.push(...table(state, columns, paint));
  if (state.tasks.some((t) => t.status === "waiting" || t.status === "failed")) {
    out.push("", `  ${paint("amber", "Reply with /answer <task> your answer")}`);
  } else if (done && state.isGit === false) {
    out.push("", paint("gray", "  The changes are in your folder."), `  ${paint("blue", "/diff")} to peek.`);
  } else if (done) {
    out.push("", paint("gray", `  It's on branch ${state.branch}. Nothing got pushed.`), `  ${paint("blue", "/diff")} to peek, ${paint("blue", "/take")} to merge it in.`);
  }
  if (state.loop?.done) out.push("", ...wrap(clean(state.loop.done), columns - 3).map((line) => `  ${line}`));
  return out.join("\n");
}
