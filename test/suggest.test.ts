import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig } from "../src/config.ts";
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
  writeFileSync(join(repo, ".env"), "KEY=1");
  writeFileSync(
    join(repo, "kanmuru.config.json"),
    JSON.stringify({ skills: { dirs: ["/"], lead: ["rules.md", "house-style", ".env", "../x.md", join(tmpdir(), "a.md")] } }),
  );
  const { skills } = loadConfig(repo);
  assert.deepEqual(skills.lead, ["rules.md", "house-style"]);
  assert.deepEqual(skills.dirs, []);
});
