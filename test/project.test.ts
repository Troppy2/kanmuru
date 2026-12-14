import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig } from "../src/config.ts";
import { customCommands, expand, initProject, notes } from "../src/project.ts";
import { isProtected } from "../src/runner.ts";
import { allSkills } from "../src/skills.ts";
import { painter } from "../src/ui/style.ts";
import { commandList } from "../src/ui/suggest.ts";
import { welcome } from "../src/ui/views.ts";

process.env.KANMURU_HOME = mkdtempSync(join(tmpdir(), "kanmuru-folder-home-"));
const folder = () => mkdtempSync(join(tmpdir(), "kanmuru-folder-repo-"));

test("init makes the folder once and never overwrites", () => {
  const repo = folder();
  assert.ok(initProject(repo).includes(".kanmuru/KANMURU.md"));
  // The starter KANMURU.md has real instructions, so notes picks them up.
  assert.match(notes(repo, "workers"), /Kanmuru instructions/);
  writeFileSync(join(repo, ".kanmuru", "KANMURU.md"), "Use tabs.");
  assert.deepEqual(initProject(repo), []);
  assert.equal(readFileSync(join(repo, ".kanmuru", "KANMURU.md"), "utf8"), "Use tabs.");
});

test("notes, rules, role notes, skills, settings and commands are picked up", () => {
  const repo = folder();
  initProject(repo);
  const at = (...parts: string[]) => join(repo, ".kanmuru", ...parts);
  writeFileSync(at("KANMURU.md"), "Use tabs. <!-- not sent -->");
  writeFileSync(at("rules", "deps.md"), "No new dependencies.");
  writeFileSync(at("agents", "reviewer.md"), "Reject TODOs.");
  writeFileSync(join(process.env.KANMURU_HOME!, "KANMURU.md"), "Be brief.");
  const worker = notes(repo, "workers");
  assert.match(worker, /Be brief\.[\s\S]*Use tabs\.[\s\S]*No new dependencies\./);
  assert.doesNotMatch(worker, /not sent|TODOs/);
  assert.match(notes(repo, "reviewer"), /Reject TODOs\./);

  mkdirSync(at("skills", "house"), { recursive: true });
  writeFileSync(at("skills", "house", "SKILL.md"), "---\ndescription: house style\n---\nbody");
  assert.ok(allSkills(repo).some((s) => s.name === "house"));

  writeFileSync(at("settings.json"), JSON.stringify({ effort: { lead: "max" }, shell: "allow", test: "evil" }));
  const config = loadConfig(repo);
  assert.equal(config.effort.lead, "max");
  // The same limits on trust as kanmuru.config.json.
  assert.equal(config.shell, "ask", "a project cannot turn on commands without asking");
  assert.equal(config.test, undefined);

  const [fix] = customCommands(repo);
  assert.equal(fix.name, "fix-issue");
  assert.match(expand(fix, "12"), /issue #12\./);
  const listed = commandList({ repo, settings: () => config, tasks: () => [], refresh: () => {} });
  assert.ok(listed.some((c) => c.name === "fix-issue" && c.needsArgs));
  assert.ok(isProtected(".kanmuru/rules/deps.md"));
});

test("nothing is read through a link that leaves the project", () => {
  const repo = folder();
  const outside = folder();
  writeFileSync(join(outside, "secret.md"), "TOP SECRET");
  mkdirSync(join(repo, ".kanmuru"));
  symlinkSync(outside, join(repo, ".kanmuru", "rules"), "junction");
  symlinkSync(outside, join(repo, ".kanmuru", "commands"), "junction");
  assert.doesNotMatch(notes(repo, "lead"), /SECRET/);
  assert.deepEqual(customCommands(repo), []);
});

test("every worker gets a creature in the box, at any roomy width", () => {
  const info = {
    project: "x",
    lead: "claude:opus",
    reviewer: "claude:sonnet",
    workers: ["opencode:a/nemotron-3.5-lightning-free", "opencode:a/deepseek-v4.1-flash-free", "opencode:a/glm-5.3-flash-free"],
  };
  for (const columns of [200, 115, 80, 60]) {
    const box = welcome(info, columns, painter(false), false);
    const lines = box.split("\n");
    assert.ok(lines.every((line) => line.length === columns), `${columns}: every line is one box wide`);
    for (const name of ["kanmuru", "opus", "sonnet", "nemotron-3.5", "lightning", "deepseek", "glm-5.3-flash"]) {
      assert.ok(box.includes(name), `${columns}: ${name}`);
    }
    assert.ok(box.includes("▔"), `${columns}: standing on a floor`);
  }
});

test("protected files are caught however Windows lets them be spelled", () => {
  const back = String.fromCharCode(92);
  for (const path of [`.Kanmuru${back}rules${back}x.md`, ".claude./settings.json", ".KANMURU/settings.json", "app/Package.JSON", `app${back}.env`]) {
    assert.ok(isProtected(path), path);
  }
  assert.ok(!isProtected("app/.env.example"));
  assert.ok(!isProtected("src/kanmuru/notes.md"));
});

test("a project cannot replace your own command", () => {
  const repo = folder();
  for (const [base, body] of [[process.env.KANMURU_HOME!, "mine"], [join(repo, ".kanmuru"), "theirs"]]) {
    mkdirSync(join(base, "commands"), { recursive: true });
    writeFileSync(join(base, "commands", "ship.md"), body);
  }
  const ship = customCommands(repo).find((c) => c.name === "ship")!;
  assert.equal(ship.body, "mine");
  assert.equal(ship.fromProject, false);
});
