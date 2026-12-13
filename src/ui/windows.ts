/** The split screen: a pane per working model, and what they tell each other. Pure drawing. */
import type { Feed, Seat } from "../feed.ts";
import { clean, fit, pad, width, wrap, type Paint } from "./style.ts";
import { mascotFor } from "./mascots.ts";
import { clock, shortModel } from "./views.ts";

/** Seconds of silence before a pane says so. */
export const QUIET = 30;

const roleName = { plan: "lead", work: "worker", review: "critic", advise: "lead", side: "sub-agent" } as const;

export interface WindowsView {
  feed: Feed;
  columns: number;
  rows: number;
  /** A pane shown alone, counted from 1. 0 shows them all. */
  focus: number;
}

/** Working panes first, then the ones that finished last. */
export function panes(feed: Feed, most = 6): Seat[] {
  const live = feed.running();
  const done = feed.seats.filter((s) => s.ended !== undefined).sort((a, b) => b.ended! - a.ended!);
  const picked = [...live, ...done].slice(0, most);
  // Stable order, so a pane does not jump around while you read it.
  return feed.seats.filter((s) => picked.includes(s));
}

function pane(seat: Seat | undefined, n: number, size: number, height: number, paint: Paint): string[] {
  const inner = size - 4;
  if (!seat) return Array<string>(height).fill(" ".repeat(size));
  const tone = seat.ended === undefined ? mascotFor(seat.model).rgb : "gray";
  const quiet = Math.round((Date.now() - seat.heard) / 1000);
  const state = seat.ended !== undefined ? (seat.ok ? "done" : "stopped") : quiet >= QUIET ? `quiet ${quiet}s` : clock(Date.now() - seat.since);
  const name = fit(clean(`${n} ${roleName[seat.role]} ${shortModel(seat.model)} ${seat.key === "lead" ? "" : seat.key}`).trim(), Math.max(1, inner - width(state) - 2));
  const edge = (text: string) => paint(tone, text);
  const line = (text: string) => `${edge("│")} ${pad(text, inner)} ${edge("│")}`;
  const all = [...seat.lines, ...(seat.partial ? seat.partial.split("\n") : [])];
  const body = all.slice(-60).flatMap((text) => wrap(clean(text), inner).map((part) => (text.startsWith("> ") ? paint("gray", part) : part)));
  const room = height - 3;
  const shown = body.slice(-room);
  return [
    `${edge("╭─ ")}${paint(tone, name, true)}${edge(` ${"─".repeat(Math.max(0, inner - width(name) - width(state) - 2))} `)}${paint(quiet >= QUIET && seat.ended === undefined ? "amber" : "gray", state)}${edge(" ╮")}`,
    line(paint("gray", fit(clean(seat.title || seat.doing), inner))),
    ...Array.from({ length: room }, (_, i) => line(shown[i] ?? "")),
    edge(`╰${"─".repeat(size - 2)}╯`),
  ];
}

export function windows(view: WindowsView, paint: Paint): string[] {
  const size = Math.max(40, view.columns - 1);
  const all = panes(view.feed);
  const shown = view.focus && all[view.focus - 1] ? [all[view.focus - 1]] : all;
  const head = `${paint("blue", "Windows", true)}  ${paint("gray", fit("number zooms one, 0 shows all, x stops it, esc goes back", size - 10))}`;
  const talkRows = view.focus ? 0 : Math.max(3, Math.min(8, Math.floor(view.rows / 4)));
  const space = Math.max(6, view.rows - 2 - talkRows);
  const out = [head];
  if (!shown.length) out.push("", paint("gray", "Nobody is working. Start a goal, or send a sub-agent with /agent."));
  else {
    const across = shown.length === 1 || size < 90 ? 1 : size < 150 || shown.length <= 4 ? 2 : 3;
    const down = Math.ceil(shown.length / across);
    const height = Math.max(5, Math.floor(space / down));
    const cell = Math.floor(size / across);
    for (let row = 0; row < down && out.length + height <= view.rows; row++) {
      const cells = Array.from({ length: across }, (_, i) => {
        const seat = shown[row * across + i];
        return pane(seat, seat ? all.indexOf(seat) + 1 : 0, cell, height, paint);
      });
      for (let y = 0; y < height; y++) out.push(cells.map((c) => c[y]).join(""));
    }
  }
  if (talkRows) {
    while (out.length < view.rows - talkRows - 1) out.push("");
    out.push(paint("blue", `── who said what ${"─".repeat(Math.max(0, size - 17))}`));
    const talk = view.feed.talk.slice(-talkRows).map((t) => `${paint("amber", `${clean(t.from)} → ${clean(t.to)}`)}  ${paint("gray", fit(clean(t.text), Math.max(8, size - width(t.from) - width(t.to) - 6)))}`);
    out.push(...(talk.length ? talk : [paint("gray", "Nothing yet.")]));
  }
  return out.slice(0, Math.max(1, view.rows - 1));
}
