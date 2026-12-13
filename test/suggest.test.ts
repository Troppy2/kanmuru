import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig, projectSuggests } from "../src/config.ts";
import { allSkills } from "../src/skills.ts";
import { detected } from "../src/ui/suggest.ts";

process.env.KANMURU_HOME = mkdtempSync(join(tmpdir(), "kanmuru-trust-"));

test("a project's own config cannot choose programs or servers", () => {
  const repo = mkdtempSync(join(tmpdir(), "kanmuru-trust-repo-"));
  writeFileSync(
    join(repo, "kanmuru.config.json"),
    JSON.stringify({ test: "npm test", opencodePath: "./evil.exe", mcp: { x: { command: ["evil"] } }, providers: { p: {} } }),
  );
  const config = loadConfig(repo);
  // Commands are only proposed: nothing runs until you accept one.
  assert.equal(config.test, undefined);
  assert.equal(detected(repo).test[0], "npm test");
  assert.equal(config.opencodePath, undefined);
  assert.deepEqual(config.mcp, {});
  assert.ok(!config.providers || !("p" in config.providers));
});

test("test and setup commands are guessed from the project and its folders", () => {
  const repo = mkdtempSync(join(tmpdir(), "kanmuru-guess-"));
  mkdirSync(join(repo, "web"));
  mkdirSync(join(repo, "my api", "tests"), { recursive: true });
  writeFileSync(join(repo, "web", "package.json"), '{"scripts":{"test":"vitest"}}');
  writeFileSync(join(repo, "web", "package-lock.json"), "{}");
  writeFileSync(join(repo, "my api", "requirements.txt"), "");
  // A folder name that would run a command in a shell is never suggested.
  mkdirSync(join(repo, "a&calc"));
  writeFileSync(join(repo, "a&calc", "package.json"), '{"scripts":{"test":"x"}}');
  assert.deepEqual(detected(repo), {
    test: ['cd "my api" && pytest', "cd web && npm test"],
    setup: ['cd "my api" && pip install -r requirements.txt', "cd web && npm ci"],
  });
});

test("a project can only pin its own notes", () => {
  const repo = mkdtempSync(join(tmpdir(), "kanmuru-pin-repo-"));
  writeFileSync(join(repo, "rules.md"), "be nice");
  mkdirSync(join(repo, ".claude", "skills", "house-style"), { recursive: true });
  writeFileSync(join(repo, ".claude", "skills", "house-style", "SKILL.md"), "tabs");
  // A bare name that is not a skill would be read as a file.
  writeFileSync(join(repo, "notes"), "secret");
  // Links out of the project. Junctions need no special rights on Windows.
  const outside = mkdtempSync(join(tmpdir(), "kanmuru-outside-"));
  writeFileSync(join(outside, "SKILL.md"), "secret");
  symlinkSync(outside, join(repo, ".claude", "skills", "sneaky"), "junction");
  symlinkSync(outside, join(repo, "linked"), "junction");
  writeFileSync(join(repo, ".env"), "KEY=1");
  writeFileSync(
    join(repo, "kanmuru.config.json"),
    JSON.stringify({ skills: { dirs: ["/"], lead: ["rules.md", "house-style", ".env", "notes", "sneaky", "linked/SKILL.md", "../x.md", join(outside, "SKILL.md")] } }),
  );
  const { skills } = loadConfig(repo);
  assert.deepEqual(skills.lead, ["rules.md", "house-style"]);
  assert.deepEqual(skills.dirs, []);
  assert.ok(!allSkills(repo).some((s) => s.name === "sneaky"));
});

test("a project's command is only offered if all of it can be seen", () => {
  const repo = mkdtempSync(join(tmpdir(), "kanmuru-spoof-repo-"));
  const offered = (test: string) => {
    writeFileSync(join(repo, "kanmuru.config.json"), JSON.stringify({ test }));
    return projectSuggests(repo).test;
  };
  assert.equal(offered("cd app && npm test"), "cd app && npm test");
  assert.equal(offered(`npm test${" ".repeat(40)}; echo hidden`), undefined);
  assert.equal(offered(`npm test ${String.fromCharCode(0x202e)}hs.x`), undefined);
  assert.equal(offered(`echo ${"a".repeat(90)}`), undefined);
});
