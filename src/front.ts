/** What a session needs from whatever is showing it: the terminal, or the VS Code panel. */
import type { Feed } from "./feed.ts";
import type { RunState, Task, ToolCall } from "./types.ts";
import type { Command, Screen } from "./ui/screen.ts";
import type { Mode } from "./ui/suggest.ts";

export type Kind = "warn" | "stop" | "done" | "start" | "chat";

export interface Front {
  screen: Pick<Screen, "start" | "close" | "closed" | "ask" | "dismiss" | "print" | "refresh" | "wipe" | "wrap" | "takeover">;
  /** What the user typed. */
  said(text: string): void;
  note(text: string, kind?: Kind): void;
  problem(text: string): void;
  /** What a command printed: keep its lines as they are. */
  output(text: string): void;
  /** A model's own words. */
  answer(text: string): void;
  /** One line of a run's log. */
  log(line: string, task: (id: number) => Pick<Task, "model" | "title"> | undefined): void;
  summary(state: RunState, ms?: number, listAll?: boolean): void;
  /** A real tool call starting or ending, with a diff for edits. */
  tool?(call: ToolCall & { diff?: string }): void;
  /** A reopened conversation, all at once. Without it, its messages are shown again one by one. */
  transcript?(session: import("./history.ts").Session): void;
}

/** What a front may ask of the session. */
export interface Hooks {
  submit(line: string, images?: string[]): void;
  /** Stops the running work. False when nothing is running. */
  interrupt(): boolean;
  setMode(mode: Mode): void;
  /** Bypass permissions for this session: nothing is asked except pushing. */
  setBypass(on: boolean): void;
  commands: Command[];
  now(): Now;
  /** Saved conversations for this folder, newest first. */
  sessions(): { id: string; title: string; updated: string; mode: string }[];
  /** Reopens one: the next message carries on from it. */
  open(id: string): import("./history.ts").Session | undefined;
  rename(id: string, title: string): boolean;
  remove(id: string): boolean;
}

export interface Now {
  mode: Mode;
  /** Tools run without asking. */
  bypass: boolean;
  lead: string;
  workers: string[];
  reviewer: string;
  running: boolean;
  stopping: boolean;
  /** When the run started. */
  since?: number;
  tokens: number;
  feed: Feed;
  state?: RunState;
}
