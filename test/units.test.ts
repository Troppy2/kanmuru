import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { attributes } from "../src/attribution.ts";
import { claudeArgs, parseClaude } from "../src/adapters/claude.ts";
import { agentFor, mcpProblems, opencodeConfig, parseEvents, parseJsonc, samePath, sessionDirectory, signInPage, turnUsage, withVariant } from "../src/adapters/opencode.ts";
import { runProcess } from "../src/proc.ts";
import { DEFAULTS, merge, splitSpec } from "../src/config.ts";
import { noPushEnv } from "../src/git.ts";
import { parsePlan, parseReply, parseVerdict } from "../src/prompts.ts";
import { isProtected } from "../src/runner.ts";
import { painter } from "../src/ui/style.ts";
import { welcome } from "../src/ui/views.ts";

const request = { role: "work" as const, prompt: "p", cwd: ".", model: "haiku", timeoutMs: 1 };

test("Claude workers get no shell and only the listed MCP servers", () => {
  const args = claudeArgs(request, merge(DEFAULTS, { mcp: { docs: { url: "http://x" } } }), "mcp.json");
  assert.equal(args[args.indexOf("--tools") + 1], "Read,Edit,Write,Grep,Glob");
  assert.ok(args.includes("--strict-mcp-config"));
  assert.ok(args.includes("mcp__docs"));
  const review = claudeArgs({ ...request, role: "review" }, DEFAULTS);
  assert.equal(review[review.indexOf("--tools") + 1], "Read,Grep,Glob");
  assert.ok(!review.includes("acceptEdits"));
});

test("OpenCode workers are denied everything but reading, editing and listed MCP", () => {
  const made = opencodeConfig(merge(DEFAULTS, { mcp: { docs: { command: ["node", "s.js"] } } }));
  const rules = made.agents.kanmuru.permissions;
  assert.deepEqual(rules[0], { action: "*", resource: "*", effect: "deny" });
  assert.ok(rules.some((r) => r.action === "docs_*" && r.effect === "allow"));
  assert.ok(!rules.some((r) => r.action === "shell" || r.action === "bash"));
  assert.ok(!made.agents["kanmuru-read"].permissions.some((r) => r.action === "edit"));
  assert.deepEqual(made.mcp.servers.docs, { type: "local", command: ["node", "s.js"], environment: undefined, codemode: false });
  assert.ok(!rules.some((r) => r.action === "execute"), "code mode would bring web requests with it");
});

test("the lead gets MCP servers too, and a guarded run gives them to nobody", () => {
  const config = merge(DEFAULTS, { mcp: { docs: { url: "http://x" } } });
  const lead = claudeArgs({ ...request, role: "plan" }, config, "mcp.json");
  assert.ok(lead.includes("--mcp-config") && lead.includes("mcp__docs"));
  assert.ok(!claudeArgs({ ...request, role: "plan", mcp: false }, config, "mcp.json").includes("--mcp-config"));
  assert.ok(!claudeArgs({ ...request, role: "review" }, config, "mcp.json").includes("--mcp-config"));

  const agents = opencodeConfig(merge(config, { shell: "allow" })).agents;
  const can = (name: string, action: string) => agents[name as keyof typeof agents].permissions.some((r) => r.action === action && r.effect === "allow");
  for (const role of ["work", "plan"] as const) {
    const open = agentFor({ ...request, role, shell: true });
    assert.ok(can(open, "shell") && can(open, "docs_*"));
    const calm = agentFor({ ...request, role });
    assert.ok(!can(calm, "shell") && can(calm, "docs_*"));
    const guarded = agentFor({ ...request, role, mcp: false });
    assert.ok(!can(guarded, "shell") && !can(guarded, "docs_*"));
  }
  assert.equal(agentFor({ ...request, role: "review", shell: true }), "kanmuru-read");
});

test("finds the sign-in page in what OpenCode prints", () => {
  const url = "http://x/authorize?response_type=code&client_id=a&state=b";
  assert.equal(signInPage(`|  ${url}`), url);
  assert.equal(signInPage("Connected to http://x/mcp"), undefined);
});

test("says which MCP servers are missing, and what to do about it", () => {
  const states = [
    { name: "a", status: { status: "connected" } },
    { name: "b", status: { status: "needs_auth" } },
    { name: "c", status: { status: "failed", error: "ECONNREFUSED" } },
  ];
  assert.deepEqual(mcpProblems(["a", "b", "c", "d"], states), [
    'MCP server "b" needs a sign-in: /mcp login b',
    'MCP server "c" did not connect (ECONNREFUSED)',
    'MCP server "d" did not connect',
  ]);
});

test("reads OpenCode's events, comments in its config, and the newest turn's tokens", () => {
  const events = `{"type":"step_start","sessionID":"ses_1"}\nnoise\n{"type":"text","sessionID":"ses_1","part":{"text":"hi"}}`;
  assert.deepEqual(parseEvents(events), { text: "hi", sessionId: "ses_1", error: undefined });
  assert.deepEqual(parseJsonc(`{ // c\n "u": "http://x", /* c */ "a": [1,], }`), { u: "http://x", a: [1] });
  const tokens = (input: number) => ({ type: "assistant", cost: 0.5, tokens: { input, output: 1, reasoning: 2, cache: { read: 3 } } });
  const exported = JSON.stringify({ messages: [{ type: "user" }, tokens(100), { type: "user" }, tokens(7), tokens(8)] });
  assert.deepEqual(turnUsage(exported), { input: 15, output: 6, cacheRead: 6, cacheWrite: 0, costUsd: 1 });
});

test("reads Claude's result", () => {
  const result = parseClaude(
    JSON.stringify({ result: "ok", session_id: "a", total_cost_usd: 0.1, usage: { input_tokens: 1, output_tokens: 2 } }),
    "",
  );
  assert.equal(result.ok, true);
  assert.equal(result.usage.costUsd, 0.1);
  assert.equal(parseClaude("", "boom").ok, false);
});

test("reads replies, plans and verdicts", () => {
  assert.deepEqual(parseReply("Done.\n**ASK:** which one?\n- TO task 2: use id\nNOTE: added it"), {
    ask: "which one?",
    messages: [{ to: 2, text: "use id" }],
    note: "added it",
    shell: [],
  });
  assert.equal(parsePlan('Here:\n```json\n[{"title":"a","instructions":"b","dependsOn":[9]}]\n```', 5)[0].dependsOn.length, 0);
  assert.throws(() => parsePlan("[]", 5));
  assert.equal(parseVerdict("APPROVE").approved, true);
  assert.equal(parseVerdict("**REJECT:** no tests").notes.includes("no tests"), true);
  assert.equal(parseVerdict("I think it is fine").approved, false);
});

test("models and protected paths", () => {
  assert.deepEqual(splitSpec("opencode:ollama/x:cloud"), ["opencode", "ollama/x:cloud"]);
  assert.throws(() => splitSpec("sonnet"));
  for (const path of ["package.json", "web/package.json", ".claude/settings.json", ".env", "a/.env.local", "opencode.json"]) {
    assert.ok(isProtected(path), path);
  }
  for (const path of ["src/a.ts", ".env.example", "docs/package.md"]) assert.ok(!isProtected(path), path);
});

test("git push fails under the worker environment", () => {
  const dir = mkdtempSync(join(tmpdir(), "kanmuru-push-"));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["remote", "add", "origin", "https://example.invalid/r.git"], { cwd: dir });
  const url = execFileSync("git", ["remote", "get-url", "--push", "origin"], { cwd: dir, env: noPushEnv(), encoding: "utf8" });
  assert.match(url, /^kanmuru-no-push:/);
});

test("child processes are told their real folder", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kanmuru-pwd-"));
  const out = await runProcess(process.execPath, ["-e", "process.stdout.write(process.env.PWD)"], {
    cwd: dir,
    timeoutMs: 30_000,
    env: { ...process.env, PWD: "somewhere-else" },
  });
  assert.equal(out.stdout, dir);
});

test("a session that ran elsewhere is detected, and the management tools are unloaded", () => {
  const exported = JSON.stringify({ info: { location: { directory: tmpdir() } } });
  assert.equal(samePath(sessionDirectory(exported)!, tmpdir()), true);
  assert.equal(samePath(tmpdir(), join(tmpdir(), "other")), false);
  assert.deepEqual(opencodeConfig(DEFAULTS).plugins, ["-opencode.tools", "-opencode.tool.skill"]);
});

test("what counts as a model crediting itself", () => {
  for (const line of ["Co-Authored-By: x", "Generated with [Claude Code](u)", "written by GPT", "made using an AI", "\u{1F916} x"]) {
    assert.ok(attributes(line), line);
  }
  for (const line of ["generated by the build", "created by the user", "// the Claude adapter", "made with care"]) {
    assert.ok(!attributes(line), line);
  }
});

test("effort reaches each harness in its own way", () => {
  const request = { role: "work" as const, prompt: "", cwd: ".", model: "opus", timeoutMs: 1, effort: "high" };
  assert.match(claudeArgs(request, DEFAULTS).join(" "), /--effort high/);
  assert.doesNotMatch(claudeArgs({ ...request, effort: undefined }, DEFAULTS).join(" "), /--effort/);
  assert.equal(withVariant("a/b", "high"), "a/b#high");
  assert.equal(withVariant("a/b#max", "high"), "a/b#max");
  assert.equal(withVariant("a/b"), "a/b");
});

test("the critters move without the welcome changing height", () => {
  const info = { project: "x", lead: "claude:opus", workers: ["opencode:opencode/big-pickle"], reviewer: "claude:sonnet" };
  const poses = Array.from({ length: 48 }, (_, beat) => welcome(info, 116, painter(false), false, beat));
  assert.ok(new Set(poses).size > 2, "something moves");
  assert.equal(new Set(poses.map((p) => p.split("\n").length)).size, 1);
});
