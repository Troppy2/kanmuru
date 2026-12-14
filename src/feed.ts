/** Who is working right now, what each one is saying, and who told whom what. */
import type { AgentEvent, Role, Usage } from "./types.ts";

export interface Seat {
  /** "lead", "#2", "review #2", "a1": one pane each, kept between calls. */
  key: string;
  role: Role;
  model: string;
  task?: number;
  title: string;
  since: number;
  /** The last time it made a sound. */
  heard: number;
  ended?: number;
  ok?: boolean;
  /** Its latest tool or state, in a few words. */
  doing: string;
  lines: string[];
  partial: string;
  /** Tokens so far, while the call is still going. */
  usage?: Usage;
  stop: () => void;
}

export interface Talk {
  at: number;
  from: string;
  to: string;
  text: string;
}

const KEPT = 200;

export class Feed {
  seats: Seat[] = [];
  talk: Talk[] = [];
  changed: () => void = () => {};

  start(who: { key: string; role: Role; model: string; task?: number; title?: string }, stop: () => void) {
    let seat = this.seats.find((s) => s.key === who.key);
    if (!seat) {
      seat = { ...who, title: who.title ?? "", since: 0, heard: 0, doing: "", lines: [], partial: "", stop };
      this.seats.push(seat);
    }
    const now = Date.now();
    Object.assign(seat, { role: who.role, model: who.model, title: who.title ?? seat.title, since: now, heard: now, ended: undefined, ok: undefined, usage: undefined, doing: "warming up", stop });
    this.changed();
    const mine = seat;
    return {
      event: (event: AgentEvent) => this.hear(mine, event),
      done: (ok: boolean, reply = "") => {
        // A model that streamed nothing still shows what it answered.
        if (reply && !mine.lines.length && !mine.partial) mine.partial = reply.slice(-4000);
        this.flush(mine);
        mine.ended = Date.now();
        mine.usage = undefined;
        mine.ok = ok;
        mine.doing = ok ? "done" : "stopped";
        this.changed();
      },
    };
  }

  private flush(seat: Seat): void {
    if (seat.partial) seat.lines.push(...seat.partial.split("\n"));
    seat.partial = "";
    if (seat.lines.length > KEPT) seat.lines.splice(0, seat.lines.length - KEPT);
  }

  private hear(seat: Seat, event: AgentEvent): void {
    seat.heard = Date.now();
    if (event.kind === "call") return;
    if (event.kind === "usage") {
      seat.usage = event.usage;
    } else if (event.kind === "tool") {
      this.flush(seat);
      seat.lines.push(`> ${event.text}`);
      seat.doing = event.text;
    } else {
      seat.doing = event.kind === "think" ? "thinking" : "writing";
      seat.partial += event.text;
      const lines = seat.partial.split("\n");
      if (lines.length > 1) {
        seat.partial = lines.pop()!;
        seat.lines.push(...lines);
      }
      if (seat.partial.length > 2000) this.flush(seat);
    }
    if (seat.lines.length > KEPT) seat.lines.splice(0, seat.lines.length - KEPT);
    this.changed();
  }

  say(from: string, to: string, text: string): void {
    this.talk.push({ at: Date.now(), from, to, text });
    if (this.talk.length > KEPT) this.talk.shift();
    this.changed();
  }

  running(): Seat[] {
    return this.seats.filter((s) => s.ended === undefined);
  }

  /** A new run starts with clean panes. Sub-agents stay. */
  clear(): void {
    this.seats = this.seats.filter((s) => s.role === "side");
    this.talk = [];
  }
}
