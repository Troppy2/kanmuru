import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULTS, merge, type Config } from "../src/config.ts";
import { git } from "../src/git.ts";
import { createRun, execute } from "../src/runner.ts";
import { allSkills } from "../src/skills.ts";
import { writeAnswer } from "../src/store.ts";
import { noUsage, type Adapter, type AgentRequest, type RunState } from "../src/types.ts";

process.env.KANMURU_HOME = mkdtempSync(join(tmpdir(), "kanmuru-home-"));

/** A project whose test fails if any .txt file contains "bad". */
function project(): string {
  const repo = mkdtempSync(join(tmpdir(), "kanmuru-repo-"));
  const run = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
  run("init", "-q", "-b", "main");
  run("config", "user.email", "test@example.invalid");
  run("config", "user.name", "test");
  writeFileSync(
    join(repo, "check.js"),
    `const fs=require("fs");for(const f of fs.readdirSync("."))if(f.endsWith(".txt")&&fs.readFileSync(f,"utf8").includes("bad")){console.log("bad in "+f);process.exit(1)}`,
  );
  writeFileSync(join(repo, "shared.txt"), "start\n");
  run("add", "-A");
  run("commit", "-q", "-m", "start");
  return repo;
}

interface Script {
  plan: { id: number; title: string; instructions: string; dependsOn?: number[] }[];
  work: (request: AgentRequest, taskId: number, nth: number) => string | Promise<string> | { error: string };
  review?: (request: AgentRequest) => string;
  advise?: (request: AgentRequest) => string;
}

function fake(script: Script) {
  const requests: AgentRequest[] = [];
  const turns = new Map<number, number>();
  const sessions = new Map<string, number>();
  const adapter: Adapter = {
    async run(request) {
      requests.push(request);
      const reply = (text: string, sessionId = "s") => ({ ok: true, text, sessionId, usage: { ...noUsage(), input: 10, output: 5 } });
      if (request.role === "plan") return reply(JSON.stringify(script.plan));
      if (request.role === "review") return reply(script.review?.(request) ?? "APPROVE");
      if (request.role === "advise") return reply(script.advise?.(request) ?? "ANSWER: yes");
      const id = request.sessionId ? sessions.get(request.sessionId)! : Number(/^Task (\d+)/m.exec(request.prompt)![1]);
      const sessionId = `session-${id}-${request.model}`;
      sessions.set(sessionId, id);
      const nth = (turns.get(id) ?? 0) + 1;
      turns.set(id, nth);
      const out = await script.work(request, id, nth);
      if (typeof out !== "string") return { ok: false, text: "", usage: noUsage(), error: out.error };
      return reply(out, sessionId);
    },
  };
  return { adapter, requests };
}

const config = (over: Record<string, unknown> = {}): Config =>
  merge(DEFAULTS, {
    planner: "fake:boss",
    mode: "build",
    reviewer: "fake:review",
    workers: ["fake:small"],
    escalation: "fake:big",
    fallback: "fake:spare",
    test: "node check.js",
    skills: { onDemand: false },
    ...over,
    ...(over.skills ? { skills: { onDemand: true, ...(over.skills as object) } } : {}),
    // These tests follow the review; the skip has its own test.
    limits: { skipReviewLines: 0, ...((over.limits as object) ?? {}) },
  });

const write = (request: AgentRequest, file: string, text: string) => writeFileSync(join(request.cwd, file), text);

async function start(script: Script, cfg = config(), repo = project()) {
  const { adapter, requests } = fake(script);
  const state = await execute(await createRun(repo, "goal"), { config: cfg, adapters: { fake: adapter } });
  return { state, requests, repo, adapter, cfg };
}

const onBranch = (state: RunState, file: string) => git(state.repo, "show", `${state.branch}:${file}`);
const statuses = (state: RunState) => state.tasks.map((t) => t.status);

test("a question is answered by the lead, with no workers", async () => {
  const requests: AgentRequest[] = [];
  const adapter: Adapter = {
    async run(request) {
      requests.push(request);
      return { ok: true, text: "ANSWER: The pad crash is the urgent one.", sessionId: "s", usage: noUsage() };
    },
  };
  const state = await createRun(project(), "what is urgent?");
  await execute(state, { config: config(), adapters: { fake: adapter } });
  assert.equal(state.answer, "The pad crash is the urgent one.");
  assert.equal(state.status, "finished");
  assert.deepEqual(requests.map((r) => r.role), ["plan", "plan"]);
});

test("plans, works, reviews and merges onto its own branch", async () => {
  const { state, repo } = await start({
    plan: [
      { id: 1, title: "one", instructions: "write one.txt" },
      { id: 2, title: "two", instructions: "write two.txt", dependsOn: [1] },
    ],
    work: (request, id) => {
      write(request, `${id}.txt`, "good\n");
      return "NOTE: wrote it";
    },
  });
  assert.equal(state.status, "finished");
  assert.deepEqual(statuses(state), ["done", "done"]);
  assert.equal(await onBranch(state, "2.txt"), "good");
  assert.equal(existsSync(join(repo, "1.txt")), false, "your checkout is untouched");
  assert.equal(await git(repo, "rev-list", "--count", "main"), "1");
  assert.equal(await git(repo, "rev-list", "--count", state.branch), "3");
  assert.doesNotMatch(await git(repo, "log", "--format=%B", state.branch), /Co-Authored-By/i);
});

test("a failing test goes back to the worker, then moves up a model", async () => {
  const { state, requests } = await start({
    plan: [{ id: 1, title: "one", instructions: "x" }],
    work: (request) => {
      write(request, "a.txt", request.model === "big" ? "good" : "bad");
      return "done";
    },
  });
  assert.deepEqual(statuses(state), ["done"]);
  const work = requests.filter((r) => r.role === "work");
  assert.deepEqual(work.map((r) => r.model), ["small", "small", "big"]);
  assert.match(work[1].prompt, /bad in a\.txt/);
  assert.equal(requests.filter((r) => r.role === "review").length, 1, "only passing work is reviewed");
});

test("work that never passes is marked failed, and your answer retries it", async () => {
  let fixed = false;
  const script: Script = {
    plan: [{ id: 1, title: "one", instructions: "x" }],
    work: (request) => {
      write(request, "a.txt", fixed ? "good" : "bad");
      return "done";
    },
  };
  const { state, cfg, adapter } = await start(script);
  assert.deepEqual(statuses(state), ["failed"]);
  assert.equal(await git(state.repo, "rev-list", "--count", state.branch), "1");

  fixed = true;
  writeAnswer(state.id, 1, "try the other way");
  await execute(state, { config: cfg, adapters: { fake: adapter } });
  assert.deepEqual(statuses(state), ["done"]);
});

test("a change to a protected file waits for you", async () => {
  const script: Script = {
    plan: [{ id: 1, title: "one", instructions: "x" }],
    work: (request) => {
      write(request, "package.json", "{}");
      return "done";
    },
  };
  const { state, requests, cfg, adapter } = await start(script);
  assert.deepEqual(statuses(state), ["waiting"]);
  assert.match(state.tasks[0].question!, /package\.json/);
  assert.equal(requests.some((r) => r.role === "review"), false);

  writeAnswer(state.id, 1, "allow");
  await execute(state, { config: cfg, adapters: { fake: adapter } });
  assert.deepEqual(statuses(state), ["done"]);
});

test("gitignored agent settings are still noticed", async () => {
  const repo = project();
  writeFileSync(join(repo, ".gitignore"), ".claude/\n");
  execFileSync("git", ["add", "-A"], { cwd: repo });
  execFileSync("git", ["commit", "-q", "-m", "ignore"], { cwd: repo });
  const { state } = await start(
    {
      plan: [{ id: 1, title: "one", instructions: "x" }],
      work: (request) => {
        mkdirSync(join(request.cwd, ".claude"), { recursive: true });
        write(request, ".claude/settings.json", "{}");
        write(request, "a.txt", "good");
        return "done";
      },
    },
    config(),
    repo,
  );
  assert.deepEqual(statuses(state), ["waiting"]);
});

test("a message reaches the other task", async () => {
  const seen: string[] = [];
  const { state } = await start({
    plan: [
      { id: 1, title: "api", instructions: "x" },
      { id: 2, title: "ui", instructions: "y", dependsOn: [1] },
    ],
    work: (request, id) => {
      seen.push(request.prompt);
      write(request, `${id}.txt`, "good");
      return id === 1 ? "TO 2: the field is called userName" : "done";
    },
  });
  assert.deepEqual(statuses(state), ["done", "done"]);
  assert.match(seen[1], /from task 1: the field is called userName/);
});

test("a worker's question is answered by the lead, or passed to you", async () => {
  const { state, requests } = await start({
    plan: [{ id: 1, title: "one", instructions: "x" }],
    work: (request, _id, nth) => {
      if (nth === 1) return "ASK: tabs or spaces?";
      write(request, "a.txt", "good");
      return "done";
    },
    advise: () => "ANSWER: spaces",
  });
  assert.deepEqual(statuses(state), ["done"]);
  assert.match(requests.filter((r) => r.role === "work")[1].prompt, /The lead says: spaces/);

  const stuck = await start({
    plan: [{ id: 1, title: "one", instructions: "x" }],
    work: () => "ASK: which price?",
    advise: () => "NEEDS_USER: What should it cost?",
  });
  assert.deepEqual(statuses(stuck.state), ["waiting"]);
  assert.equal(stuck.state.tasks[0].question, "What should it cost?");
});

test("a provider failure moves to the spare model without using an attempt", async () => {
  const { state } = await start({
    plan: [{ id: 1, title: "one", instructions: "x" }],
    work: (request) => {
      if (request.model === "small") return { error: "out of credits" };
      write(request, "a.txt", "good");
      return "done";
    },
  });
  assert.deepEqual(statuses(state), ["done"]);
  assert.equal(state.tasks[0].model, "fake:spare");
  assert.equal(state.tasks[0].attempts, 0);
});

test("two tasks that edit the same line are redone one after the other", async () => {
  const { state } = await start({
    plan: [
      { id: 1, title: "one", instructions: "x" },
      { id: 2, title: "two", instructions: "y" },
    ],
    work: async (request, id) => {
      const before = readFileSync(join(request.cwd, "shared.txt"), "utf8");
      const keep = before.startsWith("start") ? "" : before;
      // Let both tasks start from the same code.
      await new Promise((r) => setTimeout(r, id * 100));
      write(request, "shared.txt", `${keep}task ${id}\n`);
      return "done";
    },
  });
  assert.deepEqual(statuses(state), ["done", "done"]);
  const merged = await onBranch(state, "shared.txt");
  assert.match(merged, /task 1/);
  assert.match(merged, /task 2/);
});

test("close to the token limit it compacts and carries on", async () => {
  const { state, requests } = await start(
    {
      plan: [{ id: 1, title: "one", instructions: "x" }],
      work: (request, _, nth) => {
        if (nth === 1) return "Looked around.";
        write(request, "one.txt", "good\n");
        return "done";
      },
    },
    config({ limits: { tokensPerRun: 10 } }),
  );
  assert.equal(state.status, "finished");
  assert.deepEqual(statuses(state), ["done"]);
  const [, second] = requests.filter((r) => r.role === "work");
  assert.equal(second.sessionId, undefined);
  assert.match(second.prompt, /^Task 1/);
  assert.match(second.prompt, /Looked around\./);
  assert.match(second.prompt, /You changed no files/);
  assert.ok(state.log.some((line) => line.includes("compacting")));
});

test("stops the run if a worker writes into your checkout", async () => {
  const repo = project();
  const { state, requests } = await start(
    {
      plan: [{ id: 1, title: "one", instructions: "x" }],
      work: (request) => {
        writeFileSync(join(repo, "stray.txt"), "oops");
        write(request, "a.txt", "good");
        return "done";
      },
    },
    config(),
    repo,
  );
  assert.equal(state.status, "stopped");
  assert.match(state.stopReason!, /checkout/);
  assert.deepEqual(statuses(state), ["waiting"]);
  assert.equal(requests.some((r) => r.role === "review"), false);
});

function projectWithSkill(): string {
  const repo = project();
  mkdirSync(join(repo, ".claude", "skills", "house"), { recursive: true });
  writeFileSync(join(repo, ".claude", "skills", "house", "SKILL.md"), "---\nname: house\ndescription: >\n  Indentation rules\n  for this house.\n---\nAlways use tabs.\n");
  writeFileSync(join(repo, ".claude", "skills", "house", "run.js"), "process.exit(1)");
  execFileSync("git", ["add", "-A"], { cwd: repo });
  execFileSync("git", ["commit", "-q", "-m", "skill"], { cwd: repo });
  return repo;
}

const onlyProjectSkills = { hidden: allSkills(mkdtempSync(join(tmpdir(), "kanmuru-none-"))).map((s) => s.name) };

test("skills are listed by one line, copied for reading, and never committed", async () => {
  let opened = "";
  const { state, requests } = await start(
    {
      plan: [{ id: 1, title: "one", instructions: "x", skills: ["house"] } as Script["plan"][number]],
      work: (request) => {
        opened = readFileSync(join(request.cwd, ".kanmuru-skills/house/SKILL.md"), "utf8");
        assert.equal(existsSync(join(request.cwd, ".kanmuru-skills/house/run.js")), false);
        write(request, "a.txt", "good");
        return "done";
      },
    },
    config({ skills: onlyProjectSkills }),
    projectWithSkill(),
  );
  const prompt = (role: string) => requests.filter((r) => r.role === role).pop()!.prompt;
  assert.deepEqual(statuses(state), ["done"]);
  assert.match(opened, /Always use tabs/);
  assert.match(prompt("plan"), /- house: Indentation rules for this house\./);
  assert.match(prompt("work"), /Read before you start:\n- \.kanmuru-skills\/house\/SKILL\.md/);
  assert.match(prompt("review"), /told to follow/);
  for (const role of ["plan", "work", "review"]) assert.doesNotMatch(prompt(role), /Always use tabs/);
  assert.doesNotMatch(await git(state.repo, "ls-tree", "-r", "--name-only", state.branch), /kanmuru-skills/);
});

test("a pinned skill is pasted into that role's prompt only", async () => {
  const { requests } = await start(
    {
      plan: [{ id: 1, title: "one", instructions: "x" }],
      work: (request) => {
        write(request, "a.txt", "good");
        return "done";
      },
    },
    config({ skills: { onDemand: false, workers: ["house"] } }),
    projectWithSkill(),
  );
  const prompt = (role: string) => requests.filter((r) => r.role === role).pop()!.prompt;
  assert.match(prompt("work"), /## house\nAlways use tabs\./);
  assert.doesNotMatch(prompt("work"), /\.kanmuru-skills/);
  assert.doesNotMatch(prompt("plan"), /Always use tabs/);
});

test("a model may not credit itself in files or commit messages", async () => {
  const credit = ["// Generated", "by Claude"].join(" ");
  const { state, requests } = await start({
    plan: [{ id: 1, title: ["one Co-Authored-By", " Claude"].join(":"), instructions: "x" }],
    work: (request, _id, nth) => {
      write(request, "a.txt", nth === 1 ? credit + "\\ngood" : "good");
      return "done";
    },
  });
  assert.deepEqual(statuses(state), ["done"]);
  assert.match(requests.filter((r) => r.role === "work")[1].prompt, /Remove this line that credits a model/);
  assert.match(requests.find((r) => r.role === "work")!.prompt, /Never credit yourself/);
  assert.doesNotMatch(await git(state.repo, "log", "--format=%B", state.branch), /Co-Authored-By|Claude/i);
  assert.equal(await onBranch(state, "a.txt"), "good");
});

test("setup runs in every copy the tests run in, including the merged one", async () => {
  const repo = project();
  writeFileSync(join(repo, "setup.js"), 'require("fs").writeFileSync("installed.flag", "")');
  writeFileSync(join(repo, "needs.js"), 'process.exit(require("fs").existsSync("installed.flag") ? 0 : 1)');
  writeFileSync(join(repo, ".gitignore"), "installed.flag\n");
  execFileSync("git", ["add", "-A"], { cwd: repo });
  execFileSync("git", ["commit", "-q", "-m", "deps"], { cwd: repo });
  const { state } = await start(
    {
      plan: [{ id: 1, title: "one", instructions: "x" }],
      work: (request) => {
        write(request, "a.txt", "good");
        return "done";
      },
    },
    config({ setup: "node setup.js", test: "node needs.js" }),
    repo,
  );
  assert.deepEqual(statuses(state), ["done"]);
});

test("each role is asked for its own effort", async () => {
  const repo = project();
  const { adapter, requests } = fake({
    plan: [{ id: 1, title: "one", instructions: "x" }],
    work: (request, _, nth) => {
      writeFileSync(join(request.cwd, "one.txt"), nth < 3 ? "bad" : "fine");
      return "done";
    },
  });
  const cfg = { ...config(), effort: { lead: "high", workers: "low", reviewer: "medium", escalation: "max" } };
  await execute(await createRun(repo, "goal"), { config: cfg, adapters: { fake: adapter } });
  const asked = requests.map((r) => `${r.role} ${r.model} ${r.effort}`);
  assert.deepEqual(asked, ["plan fake:small high", "plan boss high", "work small low", "work small low", "work big max", "review review medium"]);
});

function projectWithoutGit(): string {
  const repo = mkdtempSync(join(tmpdir(), "kanmuru-nogit-"));
  writeFileSync(join(repo, "check.js"), `const fs=require("fs");for(const f of fs.readdirSync("."))if(f.endsWith(".txt")&&fs.readFileSync(f,"utf8").includes("bad")){console.log("bad in "+f);process.exit(1)}`);
  writeFileSync(join(repo, "shared.txt"), "start\n");
  return repo;
}

test("works on a folder that is not a git repo", async () => {
  const repo = projectWithoutGit();
  const { state, requests } = await start(
    {
      plan: [{ id: 1, title: "one", instructions: "write a.txt with good content" }],
      work: (request) => {
        write(request, "a.txt", "good\n");
        return "done";
      },
    },
    config({ test: "node check.js" }),
    repo,
  );
  assert.equal(state.status, "finished");
  assert.equal(state.isGit, false);
  assert.deepEqual(statuses(state), ["done"]);
  // Changes were copied back to the original folder.
  assert.equal(readFileSync(join(repo, "a.txt"), "utf8"), "good\n");
});

test("shell access is denied by default", async () => {
  const { state, requests } = await start(
    {
      plan: [{ id: 1, title: "one", instructions: "run a shell command" }],
      work: (request, _, nth) => {
        if (nth === 1) return "SHELL: echo hello\nNOTE: tried shell";
        write(request, "a.txt", "good\n");
        return "done";
      },
    },
    config({ shell: "deny", test: undefined }),
  );
  assert.deepEqual(statuses(state), ["done"]);
  const work = requests.filter((r) => r.role === "work");
  // The follow-up should say shell is disabled.
  assert.match(work[1].prompt, /Shell access is disabled/);
});

test("shell access in allow mode runs commands without asking", async () => {
  const { state, requests } = await start(
    {
      plan: [{ id: 1, title: "one", instructions: "write a.txt" }],
      work: (request, id, nth) => {
        if (nth === 1) return "SHELL: echo hi from shell\nNOTE: ran shell";
        write(request, "a.txt", "good\n");
        return "done";
      },
    },
    config({ shell: "allow", test: undefined }),
  );
  assert.deepEqual(statuses(state), ["done"]);
  const work = requests.filter((r) => r.role === "work");
  assert.match(work[1].prompt, /Shell output:.*hi from shell/s);
});

test("shell access in ask mode waits for the user", async () => {
  let askedShell = true;
  const script: Script = {
    plan: [{ id: 1, title: "one", instructions: "write a.txt" }],
    work: (request) => {
      if (askedShell) return "SHELL: echo hello\nNOTE: wants shell";
      write(request, "a.txt", "good\n");
      return "done";
    },
  };
  const { state } = await start(script, config({ shell: "ask", test: undefined }));
  assert.deepEqual(statuses(state), ["waiting"]);
  assert.match(state.tasks[0].question!, /echo hello/);

  // User says allow.
  writeAnswer(state.id, 1, "allow");
  askedShell = false;
  const cfg = config({ shell: "ask", test: undefined });
  const { adapter } = fake(script);
  await execute(state, { config: cfg, adapters: { fake: adapter } });
  assert.deepEqual(statuses(state), ["done"]);
});

test("shell access in ask mode is declined", async () => {
  let askedShell = true;
  const script: Script = {
    plan: [{ id: 1, title: "one", instructions: "write a.txt" }],
    work: (_request, _id, _nth) => {
      if (askedShell) return "SHELL: rm -rf /important\nNOTE: wants shell";
      write(_request, "a.txt", "good\n");
      return "done";
    },
  };
  const { state, requests } = await start(script, config({ shell: "ask", test: undefined }));
  assert.deepEqual(statuses(state), ["waiting"]);

  // User declines.
  writeAnswer(state.id, 1, "no way");
  askedShell = false;
  const cfg = config({ shell: "ask", test: undefined });
  const { adapter } = fake(script);
  await execute(state, { config: cfg, adapters: { fake: adapter } });
  assert.deepEqual(statuses(state), ["done"]);
});

test("a worker carries on while a long command runs in the background", async () => {
  const { state, requests } = await start(
    {
      plan: [{ id: 1, title: "one", instructions: "x" }],
      work: (request, _, nth) => {
        if (nth === 1) return 'SHELL: node -e "setTimeout(() => console.log(123), 1500)"';
        if (nth === 2) write(request, "one.txt", "good\n");
        return "done";
      },
    },
    config({ shell: "allow", limits: { backgroundSeconds: 0.1 } }),
  );
  assert.deepEqual(statuses(state), ["done"]);
  const [, second, third] = requests.filter((r) => r.role === "work");
  assert.match(second.prompt, /Still running in the background/);
  assert.match(third.prompt, /^123$/m);
  assert.ok(state.log.some((line) => line.includes("moved to the background")));
});

test("'touched' runs the tests of the part that changed, and no other", async () => {
  const repo = project();
  for (const part of ["web", "api"]) {
    mkdirSync(join(repo, part, "node_modules"), { recursive: true });
    writeFileSync(join(repo, part, "package.json"), JSON.stringify({ scripts: { test: part === "web" ? "node ../check.js" : "node -e process.exit(1)" } }));
  }
  execFileSync("git", ["add", "-A", "--", "web/package.json", "api/package.json"], { cwd: repo });
  execFileSync("git", ["commit", "-q", "-m", "parts"], { cwd: repo });
  const { state } = await start(
    {
      plan: [{ id: 1, title: "one", instructions: "x" }],
      work: (request) => {
        mkdirSync(join(request.cwd, "web"), { recursive: true });
        write(request, "web/one.txt", "good\n");
        return "done";
      },
    },
    config({ test: "touched" }),
    repo,
  );
  assert.deepEqual(statuses(state), ["done"]);
});

test("a small change that passes the tests is merged without a review", async () => {
  const { state, requests } = await start(
    {
      plan: [{ id: 1, title: "one", instructions: "x" }],
      work: (r) => {
        write(r, "a.txt", "good");
        return "done";
      },
    },
    config({ limits: { skipReviewLines: 40 } }),
  );
  assert.deepEqual(statuses(state), ["done"]);
  assert.equal(requests.filter((r) => r.role === "review").length, 0);
});

test("changed lines count only what was added or removed", async () => {
  const { changedLines } = await import("../src/runner.ts");
  assert.equal(changedLines("diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+new\n same"), 2);
});

test("workers with real tools ask about their own copy; reviewers get no tools", async () => {
  const { adapter, requests } = fake({
    plan: [{ id: 1, title: "one", instructions: "x" }],
    work: (r) => {
      write(r, "a.txt", "good");
      return "done";
    },
  });
  const asked: string[] = [];
  const state = await execute(await createRun(project(), "goal"), {
    config: config(),
    adapters: { fake: { ...adapter, agent: true } },
    tools: (cwd) => async (tool) => (asked.push(`${tool}@${cwd}`), { allow: true }),
  });
  assert.deepEqual(statuses(state), ["done"]);
  const work = requests.find((r) => r.role === "work")!;
  assert.ok(work.permit);
  await work.permit!("Bash", { command: "npm test" });
  assert.deepEqual(asked, [`Bash@${work.cwd}`]);
  assert.equal(requests.find((r) => r.role === "review")?.permit, undefined);
});
