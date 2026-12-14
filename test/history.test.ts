import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

process.env.KANMURU_HOME = mkdtempSync(join(tmpdir(), "kanmuru-history-"));
const h = await import("../src/history.ts");

test("a session keeps messages, tool calls, mode and model, and lists newest first", () => {
  const repo = mkdtempSync(join(tmpdir(), "kanmuru-hist-repo-"));
  const s = h.newSession(repo, "solo", "claude:sonnet");
  assert.deepEqual(h.listSessions(repo), []);
  h.record(s, { type: "said", text: "write hello.py and run it" });
  h.record(s, { type: "tool", id: "t1", name: "Bash", input: { command: "python hello.py" }, status: "running" });
  h.record(s, { type: "tool", id: "t1", name: "Bash", input: { command: "python hello.py" }, status: "ok", output: "hello" }, { resume: { model: "claude:sonnet", sessionId: "abc" } });
  h.record(s, { type: "answer", text: "Done: it prints hello." });
  const back = h.loadSession(s.id)!;
  assert.equal(back.title, "write hello.py and run it");
  assert.equal(back.items.length, 3);
  assert.equal(back.items[1].status, "ok");
  assert.equal(back.resume?.sessionId, "abc");
  assert.equal(h.listSessions(repo)[0].id, s.id);
  assert.equal(h.latestSession(repo)?.id, s.id);
  const text = h.transcriptText(back);
  assert.match(text, /User: write hello.py/);
  assert.match(text, /Tool Bash .*python hello.py.* -> ok: hello/);
  assert.match(text, /You: Done/);
  assert.ok(h.renameSession(s.id, "Hello script"));
  assert.equal(h.listSessions(repo)[0].title, "Hello script");
  assert.ok(h.deleteSession(s.id));
  assert.deepEqual(h.listSessions(repo), []);
  assert.equal(h.loadSession("../x"), undefined);
  assert.equal(h.deleteSession("../x"), false);
});
