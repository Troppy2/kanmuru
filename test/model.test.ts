import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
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
});
