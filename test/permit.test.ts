import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { choices, Permits, SESSION, ONCE, toolAsk } from "../src/permit.ts";

const repo = join(process.cwd(), "some-project");

test("work inside the folder goes ahead; secrets never open", () => {
  const p = new Permits(repo);
  assert.deepEqual(p.decide(toolAsk("Read", { file_path: join(repo, "a.ts") })), { allow: true });
  assert.deepEqual(p.decide(toolAsk("Edit", { file_path: "src/b.ts" })), { allow: true });
  assert.equal("reason" in p.decide(toolAsk("Read", { file_path: join(repo, ".env") })), true);
  assert.equal("reason" in p.decide(toolAsk("read", { filePath: "keys/server.pem" })), true);
  assert.equal("reason" in p.decide(toolAsk("Bash", { command: "cat .env" })), true);
});

test("commands are asked, and a session answer is remembered", () => {
  const p = new Permits(repo);
  const v = p.decide(toolAsk("Bash", { command: "node app.js" }));
  assert.ok("ask" in v && v.command === "node app.js");
  assert.equal(choices(v).length, 3);
  assert.equal(p.answer(v, ONCE), true);
  assert.ok("ask" in p.decide(toolAsk("Bash", { command: "node app.js" })));
  p.answer(v, SESSION);
  assert.deepEqual(p.decide(toolAsk("Bash", { command: "node app.js" })), { allow: true });
  assert.equal(p.answer(v, "No"), false);
});

test("pushing is asked every time and cannot be remembered", () => {
  const p = new Permits(repo);
  const v = p.decide(toolAsk("Bash", { command: "git push origin main" }));
  assert.ok("ask" in v && v.always);
  assert.equal(choices(v).length, 2);
  p.answer(v, SESSION);
  assert.ok("ask" in p.decide(toolAsk("Bash", { command: "git push origin main" })));
});

test("anything outside the folder is asked, with its path", () => {
  const p = new Permits(repo);
  const away = join(repo, "..", "other", "x.txt");
  const v = p.decide(toolAsk("Write", { file_path: away }));
  assert.ok("ask" in v && v.path === away);
  p.answer(v, SESSION);
  assert.deepEqual(p.decide(toolAsk("Read", { file_path: away })), { allow: true });
});

test("changing git hooks or config is asked every time", () => {
  const p = new Permits(repo);
  const v = p.decide(toolAsk("Write", { file_path: ".git/hooks/pre-commit" }));
  assert.ok("ask" in v && v.always);
  assert.deepEqual(p.decide(toolAsk("Read", { file_path: ".git/config" })), { allow: true });
});

test("web tools, sub-agents and edits with no file are asked", () => {
  const p = new Permits(repo);
  assert.ok("ask" in p.decide(toolAsk("WebFetch", { url: "https://example.com" })));
  assert.ok("ask" in p.decide(toolAsk("Task", { prompt: "x" })));
  assert.ok("ask" in p.decide(toolAsk("edit", {})));
  const away = join(repo, "..", "x.txt");
  const v = p.decide(toolAsk("edit", { filePath: "inside.txt", paths: [away] }));
  assert.ok("ask" in v && v.path === away);
});

test("searches leave secrets files out, and a search aimed at them is refused", async () => {
  const { guardSearch, NO_SECRETS } = await import("../src/permit.ts");
  assert.deepEqual(guardSearch("Grep", { pattern: "x" }), { input: { pattern: "x", glob: NO_SECRETS } });
  assert.deepEqual(guardSearch("Grep", { pattern: "x", glob: "*.ts" }), { input: { pattern: "x", glob: "*.ts" } });
  assert.ok("reason" in guardSearch("Grep", { pattern: "KEY", glob: "**/.env" }));
  assert.ok("reason" in guardSearch("grep", { pattern: "KEY", include: "*.pem" }));
  assert.deepEqual(guardSearch("Read", { file_path: "a" }), { input: { file_path: "a" } });
});

test("secrets git ignores are not counted as searchable", async () => {
  const { mkdtempSync, writeFileSync, mkdirSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { execFileSync } = await import("node:child_process");
  const { searchableSecrets } = await import("../src/permit.ts");
  const dir = mkdtempSync(join(tmpdir(), "kanmuru-secrets-"));
  writeFileSync(join(dir, "a.ts"), "x");
  assert.deepEqual(await searchableSecrets(dir), []);
  mkdirSync(join(dir, "conf"));
  writeFileSync(join(dir, "conf", ".env"), "K=1");
  writeFileSync(join(dir, "server.pem"), "k");
  assert.deepEqual((await searchableSecrets(dir)).sort(), ["conf/.env", "server.pem"]);
  execFileSync("git", ["init", "-q"], { cwd: dir });
  writeFileSync(join(dir, ".gitignore"), ".env\n");
  assert.deepEqual(await searchableSecrets(dir), ["server.pem"]);
});

test("bypass runs everything without asking, except pushing; secrets stay closed", () => {
  const p = new Permits(repo);
  p.bypass = true;
  assert.deepEqual(p.decide(toolAsk("Bash", { command: "npm install" })), { allow: true });
  assert.deepEqual(p.decide(toolAsk("Write", { file_path: join(repo, "..", "elsewhere.txt") })), { allow: true });
  assert.ok("ask" in p.decide(toolAsk("Bash", { command: "git push" })));
  assert.ok("reason" in p.decide(toolAsk("Read", { file_path: ".env" })));
  assert.ok("reason" in p.decide(toolAsk("Bash", { command: "type .env" })));
  assert.equal(p.forFolder(join(repo, "copy")).bypass, true);
});
