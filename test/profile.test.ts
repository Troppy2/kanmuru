import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "../src/cli.ts";
import { loadConfig } from "../src/config.ts";

const home = mkdtempSync(join(tmpdir(), "kanmuru-profile-"));
process.env.KANMURU_HOME = home;

test("only tested models can be picked, and a profile sets every role", async () => {
  const project = mkdtempSync(join(tmpdir(), "kanmuru-profile-repo-"));
  const said: string[] = [];
  const run = (...args: string[]) => main([...args, "--repo", project], (line) => said.push(line));
  writeFileSync(
    join(home, "models.json"),
    JSON.stringify({ models: [{ model: "opencode:a/lead", seconds: 5, lead: true }, { model: "opencode:a/hand", seconds: 9, lead: false }] }),
  );
  mkdirSync(join(home, "profiles"));
  const profile = (name: string, body: object) => writeFileSync(join(home, "profiles", `${name}.json`), JSON.stringify(body));
  profile("lean", { about: "free", planner: "opencode:a/lead", workers: ["opencode:a/hand"], effort: { lead: "low" } });
  profile("bad", { planner: "opencode:a/hand" });

  await assert.rejects(run("model", "add", "opencode:a/unknown"), /has not passed/);
  await assert.rejects(run("model", "lead", "opencode:a/hand"), /not as lead/);
  await run("model", "lead", "claude:opus");
  await run("profile", "lean");
  const config = loadConfig(project);
  assert.equal(config.planner, "opencode:a/lead");
  assert.deepEqual(config.workers, ["opencode:a/hand"]);
  assert.deepEqual(config.effort, { lead: "low" });
  await assert.rejects(run("profile", "bad"), /not as lead/);
  await assert.rejects(run("profile", "none"), /No profile/);
  await run("model", "list");
  assert.match(said.at(-1)!, /opencode:a\/hand\s+9s\s+worker/);
});
