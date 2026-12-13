import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "../src/cli.ts";
import { loadConfig } from "../src/config.ts";

process.env.KANMURU_HOME = mkdtempSync(join(tmpdir(), "kanmuru-model-"));

test("each role's model can be changed, on either harness", async () => {
  const project = mkdtempSync(join(tmpdir(), "kanmuru-model-repo-"));
  const said: string[] = [];
  const run = (...args: string[]) => main(["model", "--repo", project, ...args], (line) => said.push(line));
  await run("lead", "opencode:opencode/big-pickle");
  await run("reviewer", "claude:haiku");
  await run("add", "claude:haiku");
  const config = loadConfig(project);
  assert.equal(config.planner, "opencode:opencode/big-pickle");
  assert.equal(config.reviewer, "claude:haiku");
  assert.ok(config.workers.includes("claude:haiku"));
  await run();
  assert.match(said.at(-1)!, /lead\s+opencode:opencode\/big-pickle/);
  await assert.rejects(run("lead", "gemini:pro"), /claude or opencode/);
  await assert.rejects(run("boss", "claude:opus"), /Use:/);
  // Whatever is printed cannot drive the terminal.
  const escape = String.fromCharCode(27);
  writeFileSync(join(project, "kanmuru.config.json"), JSON.stringify({ reviewer: `claude:${escape}]0;x` }));
  await run();
  assert.ok(!said.at(-1)!.includes(escape));
});

test("effort is set per role, and only known levels get through", async () => {
  const project = mkdtempSync(join(tmpdir(), "kanmuru-effort-repo-"));
  const said: string[] = [];
  const run = (...args: string[]) => main(["effort", "--repo", project, ...args], (line) => said.push(line));
  await run("all", "low");
  await run("lead", "xhigh");
  assert.equal(loadConfig(project).effort.lead, "xhigh");
  assert.equal(loadConfig(project).effort.workers, "low");
  assert.match(said.at(-1)!, /lead\s+\S+\s+\[xhigh effort\]/);
  await run("all", "default");
  assert.deepEqual(loadConfig(project).effort, {});
  await assert.rejects(run("lead", "turbo"), /Use:/);
  writeFileSync(join(project, "kanmuru.config.json"), JSON.stringify({ effort: { lead: "max --evil", workers: "high" } }));
  assert.deepEqual(loadConfig(project).effort, { workers: "high" });
});
