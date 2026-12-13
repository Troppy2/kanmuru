import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { saved, scoreboard, usageReport } from "../src/report.ts";
import { ledgerPath, logCall } from "../src/store.ts";
import type { Call, RunState, Task } from "../src/types.ts";

process.env.KANMURU_HOME = mkdtempSync(join(tmpdir(), "kanmuru-usage-"));

const call = (model: string, role: Call["role"], task?: number): Call => ({
  task,
  role,
  model,
  ok: true,
  seconds: 1,
  usage: { input: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 100_000, costUsd: model.startsWith("claude:") ? 1 : 0 },
});
const task = (id: number, status: Task["status"], model: string) => ({ id, status, model, title: "t" }) as Task;
const state = {
  id: "20261212T100000-aaaa",
  repo: "C:/p",
  tasks: [task(1, "done", "opencode:free"), task(2, "failed", "opencode:free")],
  calls: [call("claude:opus", "plan"), call("opencode:free", "work", 1), call("opencode:free", "work", 2)],
} as RunState;

test("only finished work outside Claude counts as saved, and every call is logged", () => {
  // 1M input at $2 and 100k output at $10 a million, minus $1 for the plan call.
  assert.equal(saved(state).calls.length, 1);
  assert.equal(saved(state).usd, 2);
  assert.match(scoreboard(state), /saved \(est\.\)\s+1\s+1000\.0k\s+0\s+100\.0k\s+\$2\.000/);
  const report = usageReport([state], "C:/p", new Date("2026-12-12T12:00:00Z"));
  assert.match(report, /last 24 hours\s+1\s+3300\.0k\s+\$1\.000\s+1100\.0k\s+\$2\.000/);
  logCall(state, state.calls[0]);
  assert.equal(JSON.parse(readFileSync(ledgerPath(), "utf8")).model, "claude:opus");
});
