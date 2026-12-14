/**
 * A session for the VS Code panel: one JSON message per line, in on stdin and
 * out on stdout. Everything it can do is what the terminal session can do.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { home, profiles } from "./config.ts";
import type { Front, Hooks, Kind } from "./front.ts";
import type { Question } from "./interview.ts";
import { git } from "./git.ts";
import { killAll } from "./proc.ts";
import { gitHome } from "./runner.ts";
import { shell, type ShellOptions } from "./shell.ts";
import { totalTokens, addUsage, noUsage, type RunState } from "./types.ts";
import { clean } from "./ui/style.ts";
import { MODES } from "./ui/suggest.ts";
import { shortModel } from "./ui/views.ts";

const PICTURES = new Set(["png", "jpg", "jpeg", "gif", "webp"]);
const BIGGEST = 10_000_000;

/** Saves pictures sent by the panel, under names made here, and returns their paths. */
export function savePictures(sent: unknown): string[] {
  if (!Array.isArray(sent)) return [];
  const dir = join(home(), "images");
  return sent.slice(0, 8).flatMap((picture: { type?: unknown; data?: unknown }, i) => {
    const kind = /^image\/(\w+)$/.exec(String(picture?.type))?.[1];
    if (!kind || !PICTURES.has(kind) || typeof picture.data !== "string") return [];
    const bytes = Buffer.from(picture.data, "base64");
    if (!bytes.length || bytes.length > BIGGEST) return [];
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${Date.now()}-${i}.${kind}`);
    writeFileSync(path, bytes, { mode: 0o600 });
    return [path];
  });
}

export async function serve(options: Pick<ShellOptions, "repo" | "config" | "adapters">, input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stdout): Promise<void> {
  let hooks: Hooks | undefined;
  let last = "";
  let due: NodeJS.Timeout | undefined;
  let open = true;

  const write = (message: object) => void (open && output.write(`${JSON.stringify(message)}\n`));
  /** Sends where things stand, at most every 150 ms, and only when it changed. */
  const soon = () => {
    due ??= setTimeout(() => {
      due = undefined;
      if (!hooks) return;
      const now = hooks.now();
      const message = JSON.stringify({
        type: "now",
        mode: now.mode,
        bypass: now.bypass,
        lead: shortModel(now.lead),
        workers: now.workers.map(shortModel),
        reviewer: shortModel(now.reviewer),
        running: now.running,
        stopping: now.stopping,
        since: now.since,
        tokens: now.tokens,
        agents: now.feed.seats.map((s) => ({ key: s.key, role: s.role, model: shortModel(s.model), title: clean(s.title), doing: clean(s.doing), since: s.since, running: s.ended === undefined, ok: s.ok, lines: [...s.lines, s.partial].filter(Boolean).slice(-40).map(clean) })),
        tasks: now.state?.tasks.map((t) => ({ id: t.id, title: clean(t.title), status: t.status, question: t.question && clean(t.question) })) ?? [],
      });
      if (message === last || !open) return;
      last = message;
      output.write(`${message}\n`);
    }, 150);
  };
  const send = (message: object) => {
    write(message);
    soon();
  };

  let asked = 0;
  let asking: { id: number; done: (value?: string) => void } | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  const ask = (q: Question): Promise<string | undefined> => {
    const next = queue.then(
      () =>
        new Promise<string | undefined>((resolve) => {
          if (!open) return resolve(undefined);
          const id = ++asked;
          asking = {
            id,
            done: (value) => {
              asking = undefined;
              send({ type: "asked", id });
              resolve(value);
            },
          };
          send({ type: "ask", id, header: q.header, question: q.question, options: q.options, multi: q.multiSelect === true, command: q.command, path: q.path });
        }),
    );
    queue = next;
    return next;
  };

  let finish = () => {};
  const closed = new Promise<void>((resolve) => (finish = resolve));
  const close = () => {
    if (!open) return;
    asking?.done(undefined);
    open = false;
    clearTimeout(due);
    finish();
  };

  async function summary(state: RunState, ms?: number): Promise<void> {
    let files: string[] = [];
    if (state.branch && state.tasks.some((t) => t.status === "done")) {
      files = (await git(gitHome(state), "diff", "--name-only", "--no-renames", "-z", `${state.base}..${state.branch}`).catch(() => "")).split("\0").filter(Boolean);
    }
    const used = state.calls.reduce((sum, c) => addUsage(sum, c.usage), noUsage());
    send({
      type: "summary",
      status: state.status,
      stopReason: state.stopReason && clean(state.stopReason),
      answer: state.answer && clean(state.answer),
      done: state.loop?.done,
      seconds: ms === undefined ? undefined : Math.round(ms / 1000),
      tokens: totalTokens(used),
      cost: used.costUsd,
      isGit: state.isGit !== false,
      gitDir: state.branch ? gitHome(state) : undefined,
      base: state.base,
      branch: state.branch,
      files,
      tasks: state.tasks.map((t) => ({ id: t.id, title: clean(t.title), status: t.status, question: t.question && clean(t.question) })),
    });
  }

  const front = (given: Hooks): Front => {
    hooks = given;
    const tell = (type: string) => (text: string) => send({ type, text: clean(text) });
    return {
      screen: {
        closed,
        close,
        ask,
        dismiss: () => asking?.done(undefined),
        print: tell("output"),
        refresh: soon,
        wipe: () => send({ type: "clear" }),
        wrap: (line: string) => [line],
        takeover: () => send({ type: "note", text: "The panel already shows every agent.", kind: "chat" }),
        start: () => {
          send({
            type: "hello",
            repo: options.repo,
            modes: MODES,
            commands: given.commands.filter((c) => !c.minor).map((c) => ({ name: c.name, hint: c.hint, needsArgs: c.needsArgs === true })),
            profiles: Object.keys(profiles()),
          });
        },
      },
      said: tell("said"),
      note: (text: string, kind?: Kind) => send({ type: "note", text: clean(text), kind }),
      problem: tell("problem"),
      output: tell("output"),
      answer: tell("answer"),
      log: tell("log"),
      summary: (state, ms) => void summary(state, ms),
      transcript: (session) => write({ type: "transcript", id: session.id, items: session.items.filter((item) => item.type !== "resume") }),
      tool: (call) => send({ type: "tool", id: call.id, name: call.name, input: call.input, status: call.status, output: call.output && clean(call.output), diff: call.diff }),
    };
  };

  const leave = () => {
    // Once for the run, once for any helpers sent off on the side.
    hooks?.interrupt();
    hooks?.interrupt();
    killAll();
    close();
  };

  const lines = createInterface({ input });
  lines.on("line", (line) => {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (!hooks || !open) return;
    if (message.type === "submit") hooks.submit(String(message.text ?? ""), savePictures(message.images));
    else if (message.type === "stop") hooks.interrupt();
    else if (message.type === "mode") hooks.setMode(MODES.find((m) => m === message.mode) ?? "solo");
    else if (message.type === "answer" && message.id === asking?.id) asking?.done(typeof message.value === "string" ? message.value : undefined);
    else if (message.type === "exit") leave();
    else if (message.type === "bypass") hooks.setBypass(message.on === true);
    else if (message.type === "sessions") write({ type: "sessions", items: hooks.sessions() });
    else if (message.type === "session-open" && typeof message.id === "string") {
      const opened = hooks.open(message.id);
      if (opened) write({ type: "transcript", id: opened.id, items: opened.items.filter((item) => item.type !== "resume") });
      else write({ type: "problem", text: "That conversation is gone." });
    } else if (message.type === "session-rename" && typeof message.id === "string" && typeof message.title === "string") {
      hooks.rename(message.id, message.title);
      write({ type: "sessions", items: hooks.sessions() });
    } else if (message.type === "session-delete" && typeof message.id === "string") {
      hooks.remove(message.id);
      write({ type: "sessions", items: hooks.sessions() });
    }
    soon();
  });
  lines.on("close", leave);

  // The panel opens on this folder's latest conversation, like `kanmuru --continue`.
  await shell({ continue: true, ...options, front });
  lines.close();
}
