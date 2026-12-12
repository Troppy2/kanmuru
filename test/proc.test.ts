import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { onPath, runProcess } from "../src/proc.ts";

test("a program sitting in the project folder is never run by name", { skip: process.platform !== "win32" }, async () => {
  const project = mkdtempSync(join(tmpdir(), "kanmuru-planted-"));
  writeFileSync(join(project, "kanmuru-planted.exe"), "not a real program");
  process.chdir(project);
  // Empty and relative PATH entries both mean "look here".
  assert.equal(onPath("kanmuru-planted", ["", ".", "sub"].join(delimiter)), undefined);
  assert.equal(onPath("kanmuru-planted", project), join(project, "kanmuru-planted.exe"));
  const done = await runProcess("kanmuru-planted", [], { cwd: project, timeoutMs: 10_000 });
  assert.match(done.stderr, /not found on PATH/);
  process.chdir(tmpdir());
});
