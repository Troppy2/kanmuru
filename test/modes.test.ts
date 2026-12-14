/** Plain folders, hangs, approvals, loop, plan mode, shared folders and the new screens. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { claudeArgs, claudeReader, parseClaude } from "../src/adapters/claude.ts";
import { opencodeConfig } from "../src/adapters/opencode.ts";
import { DEFAULTS, loadConfig, merge, type Config } from "../src/config.ts";
import { lookCopy, uncommitted } from "../src/direct.ts";
import { Feed } from "../src/feed.ts";
import { git } from "../src/git.ts";
import { interview, parseInterview, saveSpec } from "../src/interview.ts";
import { runProcess } from "../src/proc.ts";
import { grantReads, parseReads, refuse } from "../src/refs.ts";
import { createRun, execute, integrationDir, taskDir, type Deps } from "../src/runner.ts";
import { listFiles } from "../src/shadow.ts";
import { shell } from "../src/shell.ts";
import { latestRun, writeAnswer } from "../src/store.ts";
import { noUsage, type Adapter, type AgentRequest, type AgentResult } from "../src/types.ts";
import { Screen } from "../src/ui/screen.ts";
import { painter, strip, width } from "../src/ui/style.ts";
import { commandList } from "../src/ui/suggest.ts";
import { windows } from "../src/ui/windows.ts";

process.env.KANMURU_HOME = mkdtempSync(join(tmpdir(), "kanmuru-modes-"));

const folder = (name = "plain") => mkdtempSync(join(tmpdir(), `kanmuru-${name}-`));
const reply = (text: string): AgentResult => ({ ok: true, text, sessionId: "s", usage: { ...noUsage(), input: 10, output: 5 } });
const config = (over: Record<string, unknown> = {}): Config =>
  merge(DEFAULTS, { planner: "fake:boss", reviewer: "fake:review", workers: ["fake:small"], escalation: "fake:big", fallback: "fake:spare", skills: { onDemand: false }, mode: "build", ...over });
const ONE = '[{"id":1,"title":"one","instructions":"x"}]';

function fake(answer: (request: AgentRequest, nth: number) => string | AgentResult) {
  const requests: AgentRequest[] = [];
  const counts = new Map<string, number>();
  const adapter: Adapter = {
    async run(request) {
      requests.push(request);
      const nth = (counts.get(request.role) ?? 0) + 1;
      counts.set(request.role, nth);
      const out = answer(request, nth);
      return typeof out === "string" ? reply(out) : out;
    },
  };
  return { requests, adapter };
}

async function run(repo: string, script: Parameters<typeof fake>[0], cfg = config(), extra: Partial<Deps> = {}) {
  const made = fake(script);
  const state = await createRun(repo, "goal");
  await execute(state, { config: cfg, adapters: { fake: made.adapter }, ...extra });
  return { state, ...made };
}

test("a question in a plain folder is answered without copying anything", async () => {
  const repo = folder();
  writeFileSync(join(repo, "notes.txt"), "hello");
  const { state, requests } = await run(repo, () => "ANSWER: hi there");
  assert.equal(state.answer, "hi there");
  assert.equal(requests[0].cwd, repo);
  assert.equal(existsSync(integrationDir(state.id)), false);
});

test("a plain folder gets back only what changed, byte for byte, and no git files", async () => {
  const repo = folder();
  const bytes = Buffer.from([0, 255, 13, 10, 128, 7]);
  writeFileSync(join(repo, "picture.bin"), bytes);
  writeFileSync(join(repo, "old.txt"), "remove me\r\n");
  writeFileSync(join(repo, "keep.txt"), "a\r\nb\r\n");
  const { state } = await run(repo, (request) => {
    if (request.role === "plan") return ONE;
    if (request.role === "review") return "APPROVE";
    writeFileSync(join(request.cwd, "new.txt"), "made\n");
    execFileSync("git", ["rm", "-q", "old.txt"], { cwd: request.cwd });
    return "done";
  });
  assert.equal(state.tasks[0].status, "done");
  assert.equal(readFileSync(join(repo, "new.txt"), "utf8"), "made\n");
  assert.equal(existsSync(join(repo, "old.txt")), false);
  assert.deepEqual(readFileSync(join(repo, "picture.bin")), bytes);
  assert.equal(readFileSync(join(repo, "keep.txt"), "utf8"), "a\r\nb\r\n");
  for (const stray of [".git", ".kanmuru-skills", ".kanmuru-refs", ".kanmuru-start.json"]) assert.equal(existsSync(join(repo, stray)), false, stray);
  // What was removed can still be found.
  assert.equal(readFileSync(join(process.env.KANMURU_HOME!, "runs", state.id, "before", "old.txt"), "utf8"), "remove me\r\n");
});

test("a repository with no commit yet works like a plain folder", async () => {
  const repo = folder();
  execFileSync("git", ["init", "-q"], { cwd: repo });
  const { state } = await run(repo, (request) => {
    if (request.role === "plan") return ONE;
    if (request.role === "review") return "APPROVE";
    writeFileSync(join(request.cwd, "first.txt"), "1");
    return "done";
  });
  assert.equal(state.isGit, false);
  assert.equal(readFileSync(join(repo, "first.txt"), "utf8"), "1");
});

test("a folder too big to copy says so", () => {
  const repo = folder();
  for (let i = 0; i < 4; i++) writeFileSync(join(repo, `${i}.txt`), "x");
  assert.throws(() => listFiles(repo, 3), /too big/);
});

test("allow runs exactly the command you were shown, and the next one asks again", async () => {
  const lines: string[] = [];
  const script = (request: AgentRequest, nth: number) => {
    if (request.role === "plan") return ONE;
    if (request.role === "review") return "APPROVE";
    if (nth === 1) return "SHELL: echo first";
    if (nth === 2) return "SHELL: echo second";
    writeFileSync(join(request.cwd, "a.txt"), "a");
    return "done";
  };
  const cfg = config({ shell: "ask" });
  const { state, adapter, requests } = await run(folder(), script, cfg, { log: (line) => lines.push(line) });
  assert.ok(lines.some((line) => line.includes("is waiting") && line.includes("echo first")), "the command is in the message");
  writeAnswer(state.id, 1, "allow");
  await execute(state, { config: cfg, adapters: { fake: adapter } });
  assert.equal(state.tasks[0].status, "waiting");
  assert.match(state.tasks[0].question!, /echo second/);
  assert.match(requests.filter((r) => r.role === "work")[1].prompt, /first/);
});

test("allowing a protected file does not allow a later change to it, or any command", async () => {
  let content = "{}";
  const script = (request: AgentRequest) => {
    if (request.role === "plan") return ONE;
    if (request.role === "review") return "APPROVE";
    writeFileSync(join(request.cwd, "package.json"), content);
    return "done";
  };
  const cfg = config({ shell: "ask" });
  const { state, adapter } = await run(folder(), script, cfg);
  assert.equal(state.tasks[0].status, "waiting");
  content = '{"scripts":{"postinstall":"other"}}';
  writeAnswer(state.id, 1, "allow");
  await execute(state, { config: cfg, adapters: { fake: adapter } });
  assert.equal(state.tasks[0].status, "waiting");
  assert.equal(state.tasks[0].shellOk, undefined);
  writeAnswer(state.id, 1, "allow");
  await execute(state, { config: cfg, adapters: { fake: adapter } });
  assert.equal(state.tasks[0].status, "done");
});

test("a worker cannot ask for commands forever", async () => {
  const { state } = await run(folder(), (request) => (request.role === "plan" ? ONE : "SHELL: echo again"), config({ shell: "allow", limits: { shellRounds: 2 } }));
  assert.equal(state.tasks[0].status, "failed");
  assert.match(state.tasks[0].question!, /kept asking/);
});

const quiet: AgentResult = { ok: false, text: "", usage: noUsage(), error: "went quiet", hung: true };

test("a lead that hangs is replaced by the spare, and a hung worker by the next model", async () => {
  const lines: string[] = [];
  const { state, requests } = await run(
    folder(),
    (request) => {
      if (request.role === "plan") return request.model === "boss" ? quiet : ONE;
      if (request.role === "review") return "APPROVE";
      if (request.model === "small") return quiet;
      writeFileSync(join(request.cwd, "a.txt"), "a");
      return "done";
    },
    config(),
    { log: (line) => lines.push(line) },
  );
  assert.equal(state.tasks[0].status, "done");
  assert.deepEqual(requests.filter((r) => r.role !== "review").map((r) => r.model), ["boss", "spare", "small", "spare"]);
  assert.ok(lines.some((line) => line === "fake:boss went quiet, so fake:spare is stepping in"));
});

test("silence is noticed, and a stop ends the process", async () => {
  const sleep = ["-e", "setTimeout(() => {}, 60000)"];
  const silent = await runProcess(process.execPath, sleep, { cwd: tmpdir(), timeoutMs: 30_000, idleMs: 300 });
  assert.equal(silent.hung, true);
  const abort = new AbortController();
  setTimeout(() => abort.abort(), 200);
  const stopped = await runProcess(process.execPath, sleep, { cwd: tmpdir(), timeoutMs: 30_000, signal: abort.signal });
  assert.equal(stopped.aborted, true);
});

test("loop mode keeps going until the lead says the goal is met", async () => {
  const repo = folder();
  const made = fake((request, nth) => {
    if (request.role === "plan") return nth < 3 ? ONE : "DONE: both halves are in.";
    if (request.role === "review") return "APPROVE";
    writeFileSync(join(request.cwd, `${nth}.txt`), "x");
    return "done";
  });
  const state = await createRun(repo, "goal");
  state.loop = { round: 1, max: 5 };
  await execute(state, { config: config(), adapters: { fake: made.adapter } });
  assert.deepEqual(state.tasks.map((t) => [t.id, t.status]), [[1, "done"], [2, "done"]]);
  assert.equal(state.loop.done, "both halves are in.");
  assert.equal(state.status, "finished");

  const stuck = await createRun(folder(), "goal");
  stuck.loop = { round: 1, max: 2 };
  let n = 0;
  await execute(stuck, {
    config: config(),
    adapters: { fake: fake((request) => (request.role === "plan" ? ONE : request.role === "review" ? "APPROVE" : (writeFileSync(join(request.cwd, `${++n}.txt`), "x"), "done"))).adapter },
  });
  assert.equal(stuck.status, "stopped");
  assert.match(stuck.stopReason!, /2 round limit/);
});

test("the lead reads outside the project only as a copy, and only if you say yes", async () => {
  const outside = folder("outside");
  writeFileSync(join(outside, "setup.md"), "how sprout does it");
  writeFileSync(join(outside, ".env"), "KEY=1");
  writeFileSync(join(outside, "List of API Keys.txt"), "KEY=2");
  const repo = folder();
  const asked: string[] = [];
  const script = (request: AgentRequest, nth: number) => {
    if (request.role === "plan") return nth === 1 ? `READ: ${outside}` : ONE;
    if (request.role === "review") return "APPROVE";
    writeFileSync(join(request.cwd, "a.txt"), "a");
    return "done";
  };
  const { state, requests } = await run(repo, script, config(), { permit: async (path) => (asked.push(path), true) });
  assert.deepEqual(asked, [outside]);
  const where = /copied to (\S+)\/ in this folder/.exec(requests[1].prompt)![1];
  for (const dir of [integrationDir(state.id), taskDir(state.id, 1)]) {
    assert.equal(readFileSync(join(dir, where, "setup.md"), "utf8"), "how sprout does it");
    assert.equal(existsSync(join(dir, where, ".env")), false);
    assert.equal(existsSync(join(dir, where, "List of API Keys.txt")), false);
  }
  assert.doesNotMatch(await git(integrationDir(state.id), "ls-files"), /kanmuru-refs/);
  assert.equal(existsSync(join(repo, ".kanmuru-refs")), false);

  const no = await run(folder(), (request, nth) => (nth === 1 ? `READ: ${outside}` : "ANSWER: fine"), config(), { permit: async () => false });
  assert.match(no.requests[1].prompt, /the user said no/);
});

test("folders that hold everything or hold keys are never offered", () => {
  assert.match(refuse(homedir())!, /too broad/);
  assert.match(refuse(process.env.KANMURU_HOME!)!, /keys or settings/);
  assert.match(refuse("relative/path")!, /full path/);
  assert.deepEqual(parseReads("thinking\nREAD: `C:\\a\\b`\n"), ["C:\\a\\b"]);
});

test("a project can lower your limits but not raise them", () => {
  const repo = folder();
  writeFileSync(join(repo, "kanmuru.config.json"), JSON.stringify({ limits: { usdPerRun: 500, parallel: 1, minutes: "lots" } }));
  const { limits } = loadConfig(repo);
  assert.equal(limits.usdPerRun, DEFAULTS.limits.usdPerRun);
  assert.equal(limits.parallel, 1);
  assert.equal(limits.minutes, DEFAULTS.limits.minutes);
});

test("the plan interview asks, takes your answers and returns a spec", async () => {
  const prompts: string[] = [];
  const answers = ["Students", "Just this"];
  const made = await interview({
    goal: "add dark mode",
    ask: async (prompt) => {
      prompts.push(prompt);
      return reply(prompts.length === 1 ? 'QUESTIONS:\n[{"header":"Who","question":"Who is it for?","options":["Students","Teachers"]},{"question":"Scope?","options":[{"label":"Just this"}]}]' : "SPEC:\n# Dark mode\nGoal: ...");
    },
    question: async () => answers.shift(),
  });
  assert.equal(made!.spec, "# Dark mode\nGoal: ...");
  assert.match(prompts[1], /Who is it for\? Students/);
  assert.ok("spec" in parseInterview("# A spec with no label"));
  const repo = folder();
  const first = saveSpec(repo, "goal", made!.spec, new Date("2026-12-12T00:00:00Z"));
  assert.equal(first, ".kanmuru/specs/2026-12-12-dark-mode.md");
  assert.equal(saveSpec(repo, "goal", made!.spec, new Date("2026-12-12T00:00:00Z")), ".kanmuru/specs/2026-12-12-dark-mode-2.md");
});

test("Claude's stream gives live text, tools and the full token count", () => {
  const events: string[] = [];
  let tokens = 0;
  const reader = claudeReader((e) => (e.kind === "usage" ? (tokens = e.usage.input + e.usage.output) : e.kind !== "call" && events.push(`${e.kind} ${e.text}`)));
  const lines = [
    { type: "stream_event", event: { type: "message_start", message: { usage: { input_tokens: 100, output_tokens: 1 } } } },
    { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "hi" } } },
    { type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "a.ts" } }] } },
    { type: "stream_event", event: { type: "message_delta", usage: { output_tokens: 20 } } },
    { type: "result", result: "ok", total_cost_usd: 0.5, usage: { input_tokens: 1 }, modelUsage: { a: { inputTokens: 100, outputTokens: 20 }, b: { inputTokens: 7 } } },
  ].map((line) => JSON.stringify(line));
  reader.push(`${lines.join("\n").slice(0, 30)}`);
  reader.push(`${lines.join("\n").slice(30)}\n`);
  assert.deepEqual(events, ["say hi", "tool Read a.ts"]);
  assert.equal(tokens, 120);
  const { usage } = parseClaude(reader.end().result, "");
  assert.equal(usage.input, 107);
  assert.equal(usage.costUsd, 0.5);
});

test("the windows fit the screen and show who said what", () => {
  const feed = new Feed();
  for (const key of ["lead", "#1", "#2"]) feed.start({ key, role: key === "lead" ? "plan" : "work", model: "opencode:opencode/big-pickle", title: "a title ".repeat(20) }, () => {}).event({ kind: "say", text: "words ".repeat(80) });
  feed.say("#1", "#2", "the field is userName");
  for (const [columns, rows] of [[60, 20], [120, 40], [200, 30]]) {
    const lines = windows({ feed, columns, rows, focus: 0 }, painter(false));
    assert.ok(lines.length < rows);
    for (const line of lines) assert.ok(width(line) <= columns, `${columns}: ${line}`);
    assert.match(lines.join("\n"), /userName/);
  }
  assert.doesNotMatch(windows({ feed, columns: 100, rows: 30, focus: 2 }, painter(false)).join("\n"), /3 worker/);
});

test("a question is answered with arrows, numbers or your own words", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  output.resume();
  const screen = new Screen({ input, output, paint: painter(false), commands: [], view: () => ({ status: [], placeholder: "", asking: false, hint: "", right: "" }), submit: () => {}, interrupt: () => false });
  screen.start();
  const ESC = String.fromCharCode(27);
  const type = async (...keys: string[]) => {
    for (const key of keys) {
      input.write(key);
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  const q = { question: "Which?", options: [{ label: "A" }, { label: "B" }] };
  const arrows = screen.ask(q);
  await new Promise((resolve) => setImmediate(resolve));
  await type(`${ESC}[B`, "\r");
  assert.equal(await arrows, "B");
  const number = screen.ask(q);
  await new Promise((resolve) => setImmediate(resolve));
  await type("1");
  assert.equal(await number, "A");
  const own = screen.ask(q);
  await new Promise((resolve) => setImmediate(resolve));
  await type("3", "my way", "\r");
  assert.equal(await own, "my way");
  const many = screen.ask({ ...q, multiSelect: true });
  await new Promise((resolve) => setImmediate(resolve));
  await type(" ", `${ESC}[B`, " ", "\r");
  assert.equal(await many, "A, B");
  const skipped = screen.ask(q);
  await new Promise((resolve) => setImmediate(resolve));
  screen.dismiss();
  assert.equal(await skipped, undefined);
  screen.close();
});

test("in a session, plan mode asks, writes the spec and a sub-agent reports back", async () => {
  const repo = folder("session");
  const fakeAdapter: Adapter = {
    async run(request) {
      if (request.role === "side") return reply("the config lives in src/config.ts");
      return reply(/The user's answers/.test(request.prompt) ? "SPEC:\n# Tiny spec\nDo the thing." : 'QUESTIONS:\n[{"question":"Which colour?","options":["Blue","Red"]}]');
    },
  };
  const input = new PassThrough();
  const output = new PassThrough();
  let seen = "";
  output.on("data", (chunk) => (seen += chunk));
  const until = async (text: string) => {
    for (let i = 0; i < 400 && !strip(seen).includes(text); i++) await new Promise((r) => setTimeout(r, 25));
    assert.ok(strip(seen).includes(text), `never saw "${text}" in:\n${strip(seen).slice(-3000)}`);
  };
  const session = shell({ repo, input, output, config: () => config(), adapters: () => ({ fake: fakeAdapter }) });
  await until("the critters type");
  input.write("/plan make it blue\n");
  await until("Which colour?");
  input.write("\n");
  await until("What now?");
  input.write("3");
  await until("Saved .kanmuru/specs/");
  input.write("/agent where is the config\n");
  await until("src/config.ts");
  input.write("/agents\n");
  await until("where is the config");
  input.write("/mode\n");
  await until("Mode plan");
  input.write("/exit\n");
  await session;
  assert.ok(existsSync(join(repo, ".kanmuru", "specs")));
});

test("a lead's full paths become relative, so a worker stays in its copy", async () => {
  const repo = folder();
  const forward = repo.replaceAll(String.fromCharCode(92), "/");
  const { requests } = await run(repo, (request) => {
    if (request.role === "plan") return JSON.stringify([{ id: 1, title: "one", instructions: `Edit ${join(repo, "a.txt")} and ${forward}/b.txt inside ${repo} only. Leave ${repo}2 alone.` }]);
    if (request.role === "review") return "APPROVE";
    writeFileSync(join(request.cwd, "a.txt"), "a");
    return "done";
  });
  const prompt = requests.find((r) => r.role === "work")!.prompt;
  assert.ok(prompt.includes(`Edit a.txt and b.txt inside . only. Leave ${repo}2 alone.`), prompt);
});

test("with a shell allowed, the lead works in a copy and what it leaves there is dropped", async () => {
  const repo = folder();
  writeFileSync(join(repo, "keep.txt"), "mine");
  const { state, requests } = await run(
    repo,
    (request) => {
      if (request.role === "plan") {
        writeFileSync(join(request.cwd, "scratch.txt"), "lead was here");
        writeFileSync(join(request.cwd, "keep.txt"), "changed by the lead");
        return ONE;
      }
      if (request.role === "review") return "APPROVE";
      writeFileSync(join(request.cwd, "a.txt"), "a");
      return "done";
    },
    config({ shell: "allow" }),
  );
  assert.equal(state.tasks[0].status, "done");
  assert.notEqual(requests[0].cwd, repo);
  assert.deepEqual(requests.map((r) => [r.role, r.shell]), [["plan", true], ["work", true], ["review", false]]);
  assert.equal(readFileSync(join(repo, "keep.txt"), "utf8"), "mine");
  assert.equal(existsSync(join(repo, "scratch.txt")), false);
  assert.equal(existsSync(join(integrationDir(state.id), "scratch.txt")), false);
});

test("only an allowed shell in a copy becomes a real shell tool", () => {
  const request = { role: "work", prompt: "", cwd: ".", model: "haiku", timeoutMs: 1, shell: true } as AgentRequest;
  const args = (over: Partial<AgentRequest>, mode: string) => claudeArgs({ ...request, ...over }, config({ shell: mode })).join(" ");
  assert.match(args({}, "allow"), /--allowedTools Bash/);
  assert.match(args({ role: "plan" }, "allow"), /Read,Grep,Glob,Bash/);
  assert.doesNotMatch(args({}, "ask"), /Bash/);
  assert.doesNotMatch(args({ shell: false }, "allow"), /Bash/);
  const agents = opencodeConfig(config({ shell: "allow" })).agents;
  const may = (name: keyof typeof agents) => agents[name].permissions.some((p) => p.action === "shell" && p.effect === "allow");
  assert.deepEqual([may("kanmuru"), may("kanmuru-lead"), may("kanmuru-read")], [true, true, false]);
});

test("a missing folder points to the nearest one, and a huge one gives only names", async () => {
  const outside = folder("big");
  mkdirSync(join(outside, "Sprout", ".claude"), { recursive: true });
  for (let i = 0; i < 501; i++) writeFileSync(join(outside, `${i}.txt`), "x");
  const shared: string[] = [];
  const g = { permit: async () => true, into: () => folder(), shared: (path: string) => void shared.push(path) };
  const missing = await grantReads([join(outside, "Sprout", ".sprout")], g);
  assert.match(missing, /does not exist\. The nearest folder that does is/);
  const names = await grantReads([outside], g);
  assert.match(names, /Sprout\/\.claude\//);
  assert.deepEqual(shared, []);
});

test("the planner's copy leaves ignored and secret files out, and notices your folder moving", async () => {
  const repo = folder();
  execFileSync("git", ["init", "-q"], { cwd: repo });
  writeFileSync(join(repo, ".gitignore"), "build/\n");
  mkdirSync(join(repo, "build"));
  writeFileSync(join(repo, "build", "out.js"), "built");
  writeFileSync(join(repo, ".env"), "KEY=1");
  writeFileSync(join(repo, "a.txt"), "not committed yet");
  const look = (await lookCopy(repo, "look-test"))!;
  assert.equal(readFileSync(join(look.dir, "a.txt"), "utf8"), "not committed yet");
  assert.equal(existsSync(join(look.dir, ".env")), false);
  assert.equal(existsSync(join(look.dir, "build")), false);
  assert.equal(await look.changed(), false);
  writeFileSync(join(repo, "a.txt"), "moved");
  assert.equal(await look.changed(), true);
});

test("the interview can read outside and can just answer", async () => {
  const turns: string[] = [];
  const made = await interview({
    goal: "what is in sprout?",
    ask: async (prompt) => (turns.push(prompt), reply(turns.length === 1 ? "READ: C:\\somewhere\\Sprout" : "ANSWER: it has a .claude folder")),
    question: async () => undefined,
    grant: async (paths) => `granted ${paths.join()}`,
  });
  assert.equal(made!.answer, "it has a .claude folder");
  assert.equal(turns[1], "granted C:\\somewhere\\Sprout");
});

test("in a session, added folders and the last exchange go with the next goal", async () => {
  const repo = folder("memory");
  const outside = folder("added");
  writeFileSync(join(outside, "notes.md"), "n");
  const prompts: string[] = [];
  const fakeAdapter: Adapter = {
    async run(request) {
      prompts.push(request.prompt);
      return reply(prompts.length === 1 ? "ANSWER: the userName field" : "ANSWER: again");
    },
  };
  const input = new PassThrough();
  const output = new PassThrough();
  let seen = "";
  output.on("data", (chunk) => (seen += chunk));
  const until = async (ready: () => boolean) => {
    for (let i = 0; i < 400 && !ready(); i++) await new Promise((r) => setTimeout(r, 25));
    assert.ok(ready(), strip(seen).slice(-3000));
  };
  const session = shell({ repo, input, output, config: () => config(), adapters: () => ({ fake: fakeAdapter }) });
  await until(() => strip(seen).includes("the critters type"));
  input.write("which field was it\n");
  await until(() => strip(seen).includes("the userName field"));
  input.write(`/add-dir ${outside}\n`);
  await until(() => strip(seen).includes("Added "));
  input.write("rename that one\n");
  await until(() => strip(seen).includes("again"));
  input.write("/exit\n");
  await session;
  assert.match(prompts[1], /Earlier in this (session|conversation)[\s\S]*which field was it[\s\S]*userName/);
  assert.match(prompts[1], /\.kanmuru-refs\//);
});

test("debug mode only accepts a fix whose test fails without it", async () => {
  const repo = folder();
  writeFileSync(join(repo, "src.txt"), "broken");
  writeFileSync(join(repo, "check.js"), "const fs = require('fs');\nif (fs.existsSync('tests/expect.txt') && fs.readFileSync('src.txt', 'utf8') !== fs.readFileSync('tests/expect.txt', 'utf8')) process.exit(1);\n");
  const made = fake((request, nth) => {
    if (request.role === "plan") return ONE;
    if (request.role === "review") return "APPROVE";
    mkdirSync(join(request.cwd, "tests"), { recursive: true });
    writeFileSync(join(request.cwd, "src.txt"), "fixed");
    if (nth === 2) writeFileSync(join(request.cwd, "tests", "nothing.txt"), "proves nothing");
    if (nth === 3) writeFileSync(join(request.cwd, "tests", "expect.txt"), "fixed");
    return "done";
  });
  const state = await createRun(repo, "goal");
  state.kind = "debug";
  await execute(state, { config: config({ test: "node check.js" }), adapters: { fake: made.adapter } });
  const work = made.requests.filter((r) => r.role === "work").map((r) => r.prompt);
  assert.match(made.requests[0].prompt, /bug report/);
  assert.match(work[1], /Add a test that fails without your fix/);
  assert.match(work[2], /passes even without your fix/);
  assert.equal(state.tasks[0].status, "done");
  assert.equal(readFileSync(join(repo, "src.txt"), "utf8"), "fixed");
});

test("race mode: two workers try, the critic picks, and only the winner lands", async () => {
  const repo = folder();
  const lines: string[] = [];
  const made = fake((request) => {
    if (request.role === "plan") return ONE;
    if (request.role === "review") return request.prompt.startsWith("Two workers") ? "PICK: B, it is cleaner" : "APPROVE";
    writeFileSync(join(request.cwd, "a.txt"), request.model);
    if (request.model === "small") writeFileSync(join(request.cwd, "extra.txt"), "loser");
    return "done";
  });
  const state = await createRun(repo, "goal");
  state.kind = "race";
  await execute(state, { config: config({ workers: ["fake:small", "fake:other"] }), adapters: { fake: made.adapter }, log: (line) => lines.push(line) });
  const work = made.requests.filter((r) => r.role === "work");
  assert.equal(work.length, 2);
  assert.notEqual(work[0].cwd, work[1].cwd);
  assert.equal(state.tasks[0].status, "done");
  assert.equal(state.tasks[0].model, "fake:other");
  assert.equal(readFileSync(join(repo, "a.txt"), "utf8"), "other");
  assert.equal(existsSync(join(repo, "extra.txt")), false);
  assert.ok(lines.some((line) => line.includes("fake:other wins")));
});

test("review reads what is not committed, without secrets", async () => {
  const repo = folder();
  await assert.rejects(uncommitted(repo), /needs a git project/);
  for (const args of [["init", "-q"], ["config", "user.name", "t"], ["config", "user.email", "t@t"]]) execFileSync("git", args, { cwd: repo });
  writeFileSync(join(repo, "a.txt"), "one\n");
  execFileSync("git", ["add", "-A"], { cwd: repo });
  execFileSync("git", ["commit", "-qm", "first"], { cwd: repo });
  assert.equal(await uncommitted(repo), undefined);
  writeFileSync(join(repo, "a.txt"), "two\n");
  writeFileSync(join(repo, "new.txt"), "brand new");
  writeFileSync(join(repo, ".env"), "KEY=sk-nope");
  const diff = (await uncommitted(repo))!;
  assert.match(diff, /\+two/);
  assert.match(diff, /new file: new\.txt\nbrand new/);
  assert.doesNotMatch(diff, /sk-nope/);
});

test("the menu lists only what there is something to do with", () => {
  const listed = commandList({ repo: folder(), settings: () => config(), tasks: () => [], refresh: () => {} });
  const shown = listed.filter((c) => !c.minor && (c.when?.() ?? true)).map((c) => c.name);
  assert.deepEqual(shown, ["help", "bypass", "mode", "agent", "usage", "model", "effort", "add-dir", "shell", "settings", "clear", "exit"]);
  // Everything that used to be there still completes when typed.
  for (const name of ["plan", "loop", "agents", "skip", "report", "models", "test", "notest", "setup", "skill", "mcp", "config", "init"]) {
    assert.ok(listed.some((c) => c.name === name), name);
  }
});

test("in a session, ask answers without starting a run", async () => {
  const repo = folder("asking");
  const seen: AgentRequest[] = [];
  const fakeAdapter: Adapter = { run: async (request) => (seen.push(request), reply("it lives in src/config.ts")) };
  const input = new PassThrough();
  const output = new PassThrough();
  let out = "";
  output.on("data", (chunk) => (out += chunk));
  const until = async (text: string) => {
    for (let i = 0; i < 400 && !strip(out).includes(text); i++) await new Promise((r) => setTimeout(r, 25));
    assert.ok(strip(out).includes(text), strip(out).slice(-3000));
  };
  const session = shell({ repo, input, output, config: () => config(), adapters: () => ({ fake: fakeAdapter }) });
  await until("the critters type");
  input.write("/mode ask\n");
  await until("Mode ask");
  input.write("where is the config\n");
  await until("src/config.ts");
  input.write("/review\n");
  await until("needs a git project");
  input.write("/exit\n");
  await session;
  assert.equal(seen.length, 1);
  assert.equal(seen[0].cwd, repo);
  assert.equal(seen[0].shell, false);
  assert.equal(latestRun(repo), undefined);
});
