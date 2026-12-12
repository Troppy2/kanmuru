import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { detected } from "../src/ui/suggest.ts";

test("test and setup commands are guessed from the project and its folders", () => {
  const repo = mkdtempSync(join(tmpdir(), "kanmuru-guess-"));
  mkdirSync(join(repo, "web"));
  mkdirSync(join(repo, "my api", "tests"), { recursive: true });
  writeFileSync(join(repo, "web", "package.json"), '{"scripts":{"test":"vitest"}}');
  writeFileSync(join(repo, "web", "package-lock.json"), "{}");
  writeFileSync(join(repo, "my api", "requirements.txt"), "");
  assert.deepEqual(detected(repo), {
    test: ['cd "my api" && pytest', "cd web && npm test"],
    setup: ['cd "my api" && pip install -r requirements.txt', "cd web && npm ci"],
  });
});
