import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { test } from "node:test";
import { claudeArgs } from "../src/adapters/claude.ts";
import { DEFAULTS, merge } from "../src/config.ts";
import { savePictures, serve } from "../src/serve.ts";
import { noUsage, type Adapter, type AgentRequest } from "../src/types.ts";

process.env.KANMURU_HOME = mkdtempSync(join(tmpdir(), "kanmuru-home-"));

/** Runs a session the way the panel does, answering each question with `reply`. */
async function panel(adapter: Adapter, lines: object[], reply: (question: Record<string, any>) => string | undefined, done: (message: Record<string, any>) => boolean, repo = mkdtempSync(join(tmpdir(), "kanmuru-serve-")), over: Record<string, unknown> = {}) {
  const input = new PassThrough();
  const seen: Record<string, any>[] = [];
  const say = (message: object) => input.write(`${JSON.stringify(message)}\n`);
  let finished = false;
  const output = new Writable({
    write(chunk, _, next) {
      for (const line of String(chunk).split("\n").filter(Boolean)) {
        const message = JSON.parse(line);
        seen.push(message);
        if (message.type === "hello") for (const sent of lines) say(sent);
        if (message.type === "ask") say({ type: "answer", id: message.id, value: reply(message) });
        if (!finished && done(message)) {
          finished = true;
          say({ type: "exit" });
        }
      }
      next();
    },
  });
  const config = () => merge(DEFAULTS, { planner: "fake:boss", workers: ["fake:small"], reviewer: "fake:review", mode: "solo", shell: "dangerous", skills: { onDemand: false }, ...over });
  await serve({ repo, config, adapters: () => ({ fake: adapter }) }, input, output);
  return { repo, seen };
}

test("the panel can ask for work, see a permission question, and answer it", async () => {
  const requests: AgentRequest[] = [];
  const adapter: Adapter = {
    async run(request) {
      requests.push(request);
      const text = requests.length === 1 ? 'SHELL: node -e "require(\'fs\').writeFileSync(\'made.txt\', \'yes\')"' : "All done.";
      return { ok: true, text, sessionId: "s", usage: noUsage() };
    },
  };
  const { repo, seen } = await panel(
    adapter,
    [{ type: "submit", text: "make a file", images: [{ type: "image/png", data: Buffer.from("png").toString("base64") }] }],
    () => "Yes, run",
    (message) => message.type === "answer" && message.text === "All done.",
  );
  assert.equal(readFileSync(join(repo, "made.txt"), "utf8"), "yes");
  const question = seen.find((m) => m.type === "ask")!;
  assert.equal(question.header, "Permission");
  assert.equal(question.options[0].label, "No");
  assert.ok(seen.some((m) => m.type === "said" && m.text === "make a file"));
  assert.equal(requests[0].images?.length, 1);
  assert.ok(existsSync(requests[0].images![0]));
});

test("only real pictures are saved, under names made here", () => {
  const data = Buffer.from("x").toString("base64");
  assert.deepEqual(savePictures([{ type: "text/html", data }, { type: "image/svg+xml", data }, { type: "image/png", data: 5 }]), []);
  assert.deepEqual(savePictures("nonsense"), []);
  const [path] = savePictures([{ type: "image/jpeg", name: "../../evil.sh", data }]);
  assert.match(path, /images[\\/]\d+-0\.jpeg$/);
});

test("Claude is given the folder of an attached picture", () => {
  const picture = join(tmpdir(), "kanmuru-pictures", "a.png");
  const args = claudeArgs({ role: "plan", prompt: "", cwd: ".", model: "haiku", timeoutMs: 1, images: [picture] }, DEFAULTS);
  assert.equal(args[args.indexOf("--add-dir") + 1], join(tmpdir(), "kanmuru-pictures"));
});

test("an agent model uses real tools; commands are asked with the command, and tool calls reach the panel", async () => {
  const adapter: Adapter = {
    agent: true,
    async run(request) {
      const input = { command: "node build.js" };
      request.onEvent?.({ kind: "call", id: "t1", name: "Write", input: { file_path: "a.txt", content: "hi" }, status: "running" });
      request.onEvent?.({ kind: "call", id: "t1", name: "Write", input: { file_path: "a.txt", content: "hi" }, status: "ok", output: "written" });
      const ran = await request.permit!("Bash", input);
      const again = await request.permit!("Bash", input);
      const secret = await request.permit!("Read", { file_path: ".env" });
      return { ok: true, text: `ran=${ran.allow} again=${again.allow} secret=${secret.allow}`, usage: noUsage() };
    },
  };
  const { seen } = await panel(adapter, [{ type: "submit", text: "build it" }], () => "Yes, for this session", (m) => m.type === "answer" && m.text.startsWith("ran="));
  const asks = seen.filter((m) => m.type === "ask");
  assert.equal(asks.length, 1);
  assert.equal(asks[0].command, "node build.js");
  assert.ok(seen.some((m) => m.type === "answer" && m.text === "ran=true again=true secret=false"));
  const tools = seen.filter((m) => m.type === "tool");
  assert.deepEqual(tools.map((t) => t.status), ["running", "ok"]);
  assert.match(tools[1].diff, /\+hi/);
});

test("a closed conversation reopens: the same model resumes its session, another model gets it written out", async () => {
  const requests: AgentRequest[] = [];
  const adapter: Adapter = {
    agent: true,
    async run(request) {
      requests.push(request);
      if (requests.length === 1) {
        request.onEvent?.({ kind: "call", id: "t1", name: "Bash", input: { command: "python fib.py" }, status: "ok", output: "55" });
        return { ok: true, text: "Wrote fib.py and ran it: 55.", sessionId: "model-1", usage: noUsage() };
      }
      return { ok: true, text: "We wrote fib.py and ran it.", sessionId: "model-2", usage: noUsage() };
    },
  };
  const said = (text: string) => (m: Record<string, any>) => m.type === "answer" && m.text === text;
  const { repo } = await panel(adapter, [{ type: "submit", text: "write fib.py and run it" }], () => "Yes, once", said("Wrote fib.py and ran it: 55."));

  // Reopened in a new session of the panel.
  const listed = await panel(adapter, [{ type: "sessions" }], () => undefined, (m) => m.type === "sessions", repo);
  const [item] = listed.seen.find((m) => m.type === "sessions")!.items;
  assert.equal(item.title, "write fib.py and run it");
  assert.equal(item.mode, "solo");
  const opened = await panel(adapter, [{ type: "session-open", id: item.id }, { type: "submit", text: "what did we just do?" }], () => undefined, said("We wrote fib.py and ran it."), repo);
  const transcript = opened.seen.find((m) => m.type === "transcript")!;
  assert.deepEqual(transcript.items.map((i: any) => i.type), ["said", "tool", "answer"]);
  assert.equal(requests[1].sessionId, "model-1");
  assert.equal(requests[1].prompt, "what did we just do?");

  // A different model has no session to resume, so it is told what happened.
  await panel(adapter, [{ type: "session-open", id: item.id }, { type: "submit", text: "and before that?" }], () => undefined, said("We wrote fib.py and ran it."), repo, { planner: "fake:other" });
  assert.equal(requests[2].sessionId, undefined);
  assert.match(requests[2].prompt, /User: write fib.py and run it[\s\S]*Tool Bash .*python fib.py.* -> ok: 55[\s\S]*You: Wrote fib.py/);

  const renamed = await panel(adapter, [{ type: "session-rename", id: item.id, title: "Fibonacci" }], () => undefined, (m) => m.type === "sessions", repo);
  assert.equal(renamed.seen.find((m) => m.type === "sessions")!.items[0].title, "Fibonacci");
  const gone = await panel(adapter, [{ type: "session-delete", id: item.id }], () => undefined, (m) => m.type === "sessions", repo);
  assert.ok(!gone.seen.find((m) => m.type === "sessions")!.items.some((s: any) => s.id === item.id));
});

test("the panel opens on the folder's latest conversation", async () => {
  const adapter: Adapter = { agent: true, run: async () => ({ ok: true, text: "made it", sessionId: "m", usage: noUsage() }) };
  const { repo } = await panel(adapter, [{ type: "submit", text: "make it" }], () => undefined, (m) => m.type === "answer");
  const again = await panel(adapter, [], () => undefined, (m) => m.type === "transcript", repo);
  const transcript = again.seen.find((m) => m.type === "transcript")!;
  assert.deepEqual(transcript.items.map((i: any) => i.text), ["make it", "made it"]);
});

test("with commands turned off, an agent's commands are refused without asking", async () => {
  const adapter: Adapter = {
    agent: true,
    async run(request) {
      const ran = await request.permit!("Bash", { command: "node x.js" });
      return { ok: true, text: `ran=${ran.allow}`, usage: noUsage() };
    },
  };
  const { seen } = await panel(adapter, [{ type: "submit", text: "go" }], () => "Yes, once", (m) => m.type === "answer", undefined, { shell: "deny" });
  assert.ok(seen.some((m) => m.type === "answer" && m.text === "ran=false"));
  assert.ok(!seen.some((m) => m.type === "ask"));
});

test("the panel can turn bypass on: commands run without a question", async () => {
  const adapter: Adapter = {
    agent: true,
    async run(request) {
      const ran = await request.permit!("Bash", { command: "node build.js" });
      return { ok: true, text: `ran=${ran.allow}`, usage: noUsage() };
    },
  };
  const { seen } = await panel(adapter, [{ type: "bypass", on: true }, { type: "submit", text: "go" }], () => "No", (m) => m.type === "answer");
  assert.ok(seen.some((m) => m.type === "answer" && m.text === "ran=true"));
  assert.ok(!seen.some((m) => m.type === "ask"));
  assert.ok(seen.some((m) => m.type === "note" && /Bypass on/.test(m.text)));
});
