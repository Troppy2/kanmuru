/**
 * Saved conversations: what you said, what the model answered, every tool call,
 * and the mode and model. One JSON file per session under ~/.kanmuru/sessions.
 * Items are the same messages the panel gets live, so a transcript replays as is.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { home } from "./config.ts";
import { newRunId, samePath } from "./store.ts";

/** One live message: said, answer, note, tool, problem... */
export type Item = { type: string; [key: string]: unknown };

export interface Session {
  id: string;
  repo: string;
  title: string;
  created: string;
  updated: string;
  mode: string;
  model: string;
  /** The model's own session, so a reopened conversation picks up where it was. */
  resume?: { model: string; sessionId: string };
  items: Item[];
}

export const sessionsDir = () => join(home(), "sessions");
const pathOf = (id: string) => {
  if (!/^[\w-]+$/.test(id)) throw new Error(`"${id}" is not a session.`);
  return join(sessionsDir(), `${id}.json`);
};

function save(session: Session): void {
  mkdirSync(sessionsDir(), { recursive: true });
  const path = pathOf(session.id);
  writeFileSync(`${path}.tmp`, JSON.stringify(session));
  try {
    renameSync(`${path}.tmp`, path);
  } catch {
    writeFileSync(path, JSON.stringify(session));
  }
}

export function loadSession(id: string): Session | undefined {
  try {
    return JSON.parse(readFileSync(pathOf(id), "utf8"));
  } catch {
    return undefined;
  }
}

export function newSession(repo: string, mode: string, model: string, title = "New conversation"): Session {
  const now = new Date().toISOString();
  const session: Session = { id: newRunId(), repo, title, created: now, updated: now, mode, model, items: [] };
  save(session);
  return session;
}

/** Adds what happened. The first thing you say becomes the title. */
export function record(session: Session, item: Item, changes: Partial<Pick<Session, "mode" | "model" | "resume">> = {}): void {
  // A tool call is one item: its end replaces its start.
  const at = item.type === "tool" ? session.items.findIndex((i) => i.type === "tool" && i.id === item.id) : -1;
  if (at >= 0) session.items[at] = item;
  else session.items.push(item);
  if (item.type === "said" && session.title === "New conversation") session.title = titleOf(String(item.text ?? ""));
  Object.assign(session, changes);
  session.updated = new Date().toISOString();
  save(session);
}

export const titleOf = (text: string) => {
  const line = text.trim().split("\n")[0].replace(/\s+/g, " ");
  return line.length > 60 ? `${line.slice(0, 57)}...` : line || "New conversation";
};

/** Newest first. Only this project's, when repo is given. */
export function listSessions(repo?: string): { id: string; title: string; updated: string; mode: string }[] {
  if (!existsSync(sessionsDir())) return [];
  return readdirSync(sessionsDir())
    .filter((name) => name.endsWith(".json"))
    .flatMap((name) => {
      const session = loadSession(name.slice(0, -5));
      return session && (!repo || samePath(session.repo, repo)) && session.items.length ? [session] : [];
    })
    .sort((a, b) => b.updated.localeCompare(a.updated))
    .map(({ id, title, updated, mode }) => ({ id, title, updated, mode }));
}

export function latestSession(repo: string): Session | undefined {
  const [newest] = listSessions(repo);
  return newest && loadSession(newest.id);
}

export function renameSession(id: string, title: string): boolean {
  const session = loadSession(id);
  if (!session) return false;
  session.title = titleOf(title);
  save(session);
  return true;
}

export function deleteSession(id: string): boolean {
  try {
    if (!existsSync(pathOf(id))) return false;
    rmSync(pathOf(id));
    return true;
  } catch {
    return false;
  }
}

const MAX_CONTEXT = 40_000;

/**
 * The conversation so far, written out for a model that was not there: everything
 * said, and each tool call with a little of its output. The newest is kept when it
 * is too long.
 */
export function transcriptText(session: Pick<Session, "items">): string {
  const lines: string[] = [];
  for (const item of session.items) {
    const text = String(item.text ?? "");
    if (item.type === "said") lines.push(`User: ${text}`);
    else if (item.type === "answer") lines.push(`You: ${text}`);
    else if (item.type === "tool") {
      const input = JSON.stringify(item.input ?? {});
      const output = String(item.output ?? "").slice(0, 600);
      lines.push(`Tool ${item.name} ${input.slice(0, 300)} -> ${item.status}${output ? `: ${output}` : ""}`);
    } else if (item.type === "problem") lines.push(`(error: ${text})`);
  }
  let all = lines.join("\n");
  if (all.length > MAX_CONTEXT) all = `(earlier part cut)\n${all.slice(-MAX_CONTEXT)}`;
  return all;
}
