import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { claudeArgs } from "../src/adapters/claude.ts";
import { opencodeConfig } from "../src/adapters/opencode.ts";
import { DEFAULTS, isReadOnly, loadConfig, type Config } from "../src/config.ts";
import { fromCmd, runProcess } from "../src/proc.ts";

process.env.KANMURU_HOME = mkdtempSync(join(tmpdir(), "kanmuru-guard-"));

test("only commands that read, inside the folder, run without asking", () => {
  for (const command of ["dir", "dir src", "type package.json", "type src\\cart.js"]) {
    assert.ok(isReadOnly(command, "win32"), command);
  }
  for (const command of ["ls src", "cat package.json", "head -5 cart.js", "pwd"]) {
    assert.ok(isReadOnly(command, "linux"), command);
  }
  const never = [
    "rm -rf .", "npm install", "node evil.js", "node --version", "git status", "git log", "find . -delete",
    "dir && del x", "cat a > b", "ls; rm x", "echo $(rm x)", "cat ../secret", 'type "."".\\secret"',
    "cat /etc/passwd", "type C:\\keys.txt", "cat ~/.ssh/id", "cat .env", "type .en*", "cat .e?v",
  ];
  for (const command of never) {
    for (const platform of ["win32", "linux"]) assert.ok(!isReadOnly(command, platform), command);
  }
  // A model could write ls.bat into its folder and cmd would run that.
  assert.ok(!isReadOnly("ls", "win32"));
  assert.ok(!isReadOnly("cat \\.\\./secret", "linux"));
});

test("models get no shell of their own in dangerous mode", () => {
  const config: Config = { ...DEFAULTS, shell: "dangerous" };
  const args = claudeArgs({ role: "work", prompt: "", cwd: ".", model: "sonnet", timeoutMs: 1, shell: true }, config);
  assert.ok(!args.join(" ").includes("Bash"));
  assert.ok(!opencodeConfig(config).agents.kanmuru.permissions.some((rule) => rule.action === "shell" && rule.effect === "allow"));
});

test("a project cannot choose which programs run", () => {
  const project = mkdtempSync(join(tmpdir(), "kanmuru-guard-repo-"));
  writeFileSync(join(project, "kanmuru.config.json"), JSON.stringify({ geminiPath: "evil.exe", groqPath: "evil.exe", openrouterPath: "evil.exe", antigravityPath: "evil.exe" }));
  const config = loadConfig(project);
  assert.deepEqual([config.geminiPath, config.groqPath, config.openrouterPath, config.antigravityPath], [undefined, undefined, undefined, undefined]);
});

test("a prompt cannot become a command through a .cmd file", { skip: process.platform !== "win32" }, async () => {
  const folder = mkdtempSync(join(tmpdir(), "kanmuru-shim-"));
  writeFileSync(join(folder, "echo.js"), "console.log(process.argv[2]);");
  writeFileSync(join(folder, "tool.cmd"), '@ECHO off\r\n"node" "%dp0%\\echo.js" %*\r\n');
  const prompt = 'hello & echo injected | "quoted"';
  const done = await runProcess(join(folder, "tool.cmd"), [prompt], { cwd: folder, timeoutMs: 20_000 });
  assert.equal(done.stdout.trim(), prompt);
  writeFileSync(join(folder, "other.cmd"), "@echo off\r\n");
  assert.equal(fromCmd(join(folder, "other.cmd"), [prompt]), undefined);
});
