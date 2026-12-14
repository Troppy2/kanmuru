import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { partCommands, testParts, touched } from "../src/parts.ts";

function project(): string {
  const repo = mkdtempSync(join(tmpdir(), "kanmuru-parts-"));
  mkdirSync(join(repo, "web"));
  mkdirSync(join(repo, "api"));
  mkdirSync(join(repo, "docs"));
  writeFileSync(join(repo, "web", "package.json"), JSON.stringify({ scripts: { test: "vitest run" } }));
  writeFileSync(join(repo, "web", "package-lock.json"), "{}");
  writeFileSync(join(repo, "api", "pytest.ini"), "[pytest]");
  return repo;
}

test("only the parts that changed are tested", () => {
  const parts = testParts(project());
  const names = (files: string[]) => touched(parts, files).map((part) => part.folder);
  assert.deepEqual(names(["web/a.ts"]), ["web"]);
  assert.deepEqual(names(["api/a.py", "web/a.ts"]), ["api", "web"]);
  assert.deepEqual(names(["docs/a.md", "website.txt"]), []);
});

test("a copy installs node packages once", () => {
  const repo = project();
  const web = testParts(repo).find((part) => part.folder === "web")!;
  assert.deepEqual(partCommands(web, repo, repo), ["npm ci", "npm test"]);
  mkdirSync(join(repo, "web", "node_modules"));
  assert.deepEqual(partCommands(web, repo, repo), ["npm test"]);
});
