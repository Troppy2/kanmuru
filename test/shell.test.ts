import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { DEFAULTS, merge } from "../src/config.ts";
import { shell, splitArgs } from "../src/shell.ts";
import { noUsage, type Adapter } from "../src/types.ts";
import { strip } from "../src/ui/style.ts";

process.env.KANMURU_HOME = mkdtempSync(join(tmpdir(), "kanmuru-shell-"));

test("a session takes a goal, asks how to test it, runs it and merges on /take", async () => {
  const repo = mkdtempSync(join(tmpdir(), "kanmuru-shell-repo-"));
  const run = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
  run("init", "-q", "-b", "main");
  run("config", "user.email", "test@example.invalid");
  run("config", "user.name", "test");
  run("commit", "-q", "--allow-empty", "-m", "start");

  const fake: Adapter = {
    async run(request) {
      const reply = (text: string) => ({ ok: true, text, sessionId: "s", usage: noUsage() });
      if (request.role === "plan") return reply('[{"id":1,"title":"make a file","instructions":"x"}]');
      if (request.role === "review") return reply("APPROVE");
      writeFileSync(join(request.cwd, "made.txt"), "hi");
      return reply("done");
    },
  };
  const input = new PassThrough();
  const output = new PassThrough();
  let seen = "";
  output.on("data", (chunk) => (seen += chunk));
  const plain = () => strip(seen);
  const until = async (text: string) => {
    for (let i = 0; i < 600 && !plain().includes(text); i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(plain().includes(text), `never saw "${text}" in:\n${plain()}`);
  };

  const session = shell({
    repo,
    input,
    output,
    config: () => merge(DEFAULTS, { planner: "fake:a", reviewer: "fake:b", workers: ["fake:c"], skills: { onDemand: false }, mode: "build" }),
    adapters: () => ({ fake }),
  });
  await until("the critters type");
  input.write("make a file\n");
  await until("How should I test");
  input.write("\n");
  await until("/take to merge it in");
  input.write("/take\n");
  await until("Merged kanmuru/");
  input.write("/nonsense\n");
  await until("Unknown command");
  input.write("/exit\n");
  await session;
  assert.equal(run("show", "HEAD:made.txt"), "hi");
});

test("splits a command line with quotes", () => {
  assert.deepEqual(splitArgs('mcp add files "a b" c'), ["mcp", "add", "files", "a b", "c"]);
});
