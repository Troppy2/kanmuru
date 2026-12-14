import assert from "node:assert/strict";
import { test } from "node:test";
import { answerControl, claudeArgs, claudeReader } from "../src/adapters/claude.ts";
import { DEFAULTS } from "../src/config.ts";
import type { AgentEvent } from "../src/types.ts";

const permit = async (tool: string, input: Record<string, unknown>) => (input.command === "rm -rf /" ? { allow: false, reason: "no" } : { allow: true });

test("agent mode gives Claude real tools and sends every ask to Kanmuru", () => {
  const args = claudeArgs({ role: "work", prompt: "", cwd: ".", model: "haiku", timeoutMs: 1, permit }, DEFAULTS);
  assert.equal(args[args.indexOf("--tools") + 1], "Read,Write,Edit,Grep,Glob,Bash");
  assert.equal(args[args.indexOf("--permission-prompt-tool") + 1], "stdio");
  assert.equal(args[args.indexOf("--permission-mode") + 1], "default");
  assert.equal(args[args.indexOf("--input-format") + 1], "stream-json");
  assert.ok(!args.includes("--allowedTools"));
  // No MCP servers: plugins, skills and hooks stay out, to save tokens and start-up time.
  assert.ok(args.includes("--safe-mode"));
});

test("a permission request is answered from the permit", async () => {
  const sent: any[] = [];
  const io = { send: (line: string) => sent.push(JSON.parse(line)), wait: () => {} };
  await answerControl({ request_id: "a", request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "node x.js" } } }, permit, io);
  await answerControl({ request_id: "b", request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "rm -rf /" } } }, permit, io);
  assert.deepEqual(sent[0].response, { subtype: "success", request_id: "a", response: { behavior: "allow", updatedInput: { command: "node x.js" } } });
  assert.equal(sent[1].response.response.behavior, "deny");
});

test("tool calls are reported when they start and when they end", () => {
  const events: AgentEvent[] = [];
  const reader = claudeReader((e) => events.push(e));
  reader.push(`${JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "node a.js" } }] } })}\n`);
  reader.push(`${JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "boom", is_error: true }] } })}\n`);
  const calls = events.filter((e) => e.kind === "call");
  assert.deepEqual(calls.map((c) => c.kind === "call" && c.status), ["running", "error"]);
  assert.equal(calls[1].kind === "call" && calls[1].output, "boom");
});

test("OpenCode's events become tool calls, and its asks are answered from the permit", async () => {
  const { agentEvents, modelRef, opencodeConfig } = await import("../src/adapters/opencode.ts");
  assert.deepEqual(modelRef("nvidia/nvidia/x", "high"), { providerID: "nvidia", id: "nvidia/x", variant: "high" });
  assert.equal(opencodeConfig(DEFAULTS).agents["kanmuru-agent"].permissions[0].effect, "ask");
  const events: AgentEvent[] = [];
  const replies: string[] = [];
  const r = agentEvents("s1", { onEvent: (e) => events.push(e), permit }, async (id, decision) => void replies.push(`${id}:${decision}`));
  const d = (type: string, data: object) => r.hear({ type, data: { sessionID: "s1", ...data } });
  await d("session.tool.input.started", { id: "c1", name: "shell" });
  await d("session.tool.called", { id: "c1", input: { command: "node x.js" } });
  await d("permission.asked", { id: "p1", action: "shell", resources: ["node x.js"], source: { id: "c1" } });
  await d("permission.asked", { id: "p2", action: "shell", resources: ["rm -rf /"], source: { id: "nope" } });
  await d("session.tool.success", { id: "c1", content: [{ type: "text", text: "42" }] });
  await r.hear({ type: "session.text.ended", data: { sessionID: "other", text: "not mine" } });
  await d("session.text.ended", { text: "It printed 42." });
  await d("session.step.ended", { tokens: { input: 10, output: 2 } });
  await d("session.execution.succeeded", {});
  assert.equal(await r.ended, undefined);
  assert.deepEqual(replies, ["p1:once", "p2:reject"]);
  assert.equal(r.text(), "It printed 42.");
  assert.equal(r.usage().input, 10);
  const calls = events.filter((e) => e.kind === "call");
  assert.deepEqual(calls.map((c) => c.kind === "call" && `${c.name}:${c.status}:${c.output ?? ""}`), ["shell:running:", "shell:ok:42"]);
});
