import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { apiAgent } from "../src/adapters/api.ts";
import { globToRegex, runTool } from "../src/tools.ts";
import type { AgentEvent } from "../src/types.ts";

const call = (id: string, name: string, args: object) => ({ id, type: "function", function: { name, arguments: JSON.stringify(args) } });
const reply = (message: object) => new Response(JSON.stringify({ choices: [{ message }], usage: { prompt_tokens: 100, completion_tokens: 10 } }));

test("an API model writes, runs, fixes and reports through Kanmuru's own tools", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "kanmuru-api-"));
  const steps = [
    { content: null, tool_calls: [call("1", "write", { path: "x.js", content: "console.log(6*7" })] },
    { content: null, tool_calls: [call("2", "bash", { command: "node x.js" })] },
    { content: null, tool_calls: [call("3", "edit", { path: "x.js", old_string: "6*7", new_string: "6*7)" })] },
    { content: null, tool_calls: [call("4", "bash", { command: "node x.js" })] },
    { content: "It prints 42." },
  ];
  const sent: any[] = [];
  const fetcher = (async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)));
    return reply(steps[sent.length - 1]);
  }) as typeof fetch;
  const asked: string[] = [];
  const events: AgentEvent[] = [];
  const result = await apiAgent(
    { name: "Fake", baseUrl: "http://x", key: "k", keyHint: "" },
    { role: "work", prompt: "make it", cwd, model: "m", timeoutMs: 60_000, permit: async (tool) => (asked.push(tool), { allow: true }), onEvent: (e) => events.push(e) },
    fetcher,
  );
  assert.equal(result.ok, true);
  assert.equal(result.text, "It prints 42.");
  assert.equal(result.usage.input, 500);
  assert.deepEqual(asked, ["Write", "Bash", "Edit", "Bash"]);
  const toolMessages = sent[4].messages.filter((m: any) => m.role === "tool").map((m: any) => m.content);
  assert.match(toolMessages[1], /SyntaxError|missing/);
  assert.match(toolMessages[3], /^42/);
  assert.equal(readFileSync(join(cwd, "x.js"), "utf8"), "console.log(6*7)");
  assert.equal(events.filter((e) => e.kind === "call").length, 8);

  // A follow-up resumes the same conversation.
  steps.push({ content: "We fixed x.js." });
  const again = await apiAgent({ name: "Fake", baseUrl: "http://x", key: "k", keyHint: "" }, { role: "work", prompt: "what did we do?", cwd, model: "m", timeoutMs: 60_000, sessionId: result.sessionId, permit: async () => ({ allow: true }) }, fetcher);
  assert.equal(again.text, "We fixed x.js.");
  assert.ok(sent[5].messages.length > 8);
});

test("a refused tool is not run, and the model is told why", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "kanmuru-api-"));
  const out = await runTool("bash", { command: "node -e \"require('fs').writeFileSync('no.txt','x')\"" }, { cwd, timeoutMs: 10_000, permit: async () => ({ allow: false, reason: "The user said no." }) });
  assert.deepEqual(out, { output: "The user said no.", error: true });
  assert.ok(!existsSync(join(cwd, "no.txt")));
});

test("search skips secrets files, and globs match paths", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "kanmuru-api-"));
  writeFileSync(join(cwd, ".env"), "TOKEN=zebra");
  writeFileSync(join(cwd, "a.ts"), "const zebra = 1;");
  const out = await runTool("grep", { pattern: "zebra" }, { cwd, timeoutMs: 1000, permit: async () => ({ allow: true }) });
  assert.equal(out.output, "a.ts:1: const zebra = 1;");
  assert.ok(globToRegex("src/**/*.ts").test("src/a/b.ts"));
  assert.ok(globToRegex("src/**/*.ts").test("src/b.ts"));
  assert.ok(!globToRegex("*.ts").test("src/b.ts"));
});
