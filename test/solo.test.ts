import assert from "node:assert/strict";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { test } from "node:test";
import { DEFAULTS, type Config } from "../src/config.ts";
import { shell } from "../src/shell.ts";
import { noUsage, type Adapter, type AgentRequest } from "../src/types.ts";

process.env.KANMURU_HOME = mkdtempSync(join(tmpdir(), "kanmuru-solo-"));

test("solo works in your folder, and a command runs only after you say yes", async () => {
  const folder = mkdtempSync(join(tmpdir(), "kanmuru-solo-folder-"));
  const input = Object.assign(new PassThrough(), { setRawMode: () => {} });
  let seen = "";
  const output = Object.assign(new Writable({ write: (chunk, _, done) => ((seen += String(chunk)), done()) }), { columns: 100, rows: 40 });
  const requests: AgentRequest[] = [];
  const fake: Adapter = {
    async run(request) {
      requests.push(request);
      const first = !request.prompt.startsWith("Shell output") && !request.prompt.includes("declined");
      if (first) writeFileSync(join(request.cwd, `${requests.length}.md`), "hi");
      const text = first ? `Making a folder.\nSHELL: mkdir made-${requests.length}` : "All done here.";
      return { ok: true, text, sessionId: "s1", usage: noUsage() };
    },
  };
  const config: Config = { ...DEFAULTS, mode: "solo", planner: "fake:one", shell: "dangerous" };
  const until = async (ready: () => boolean) => {
    for (let i = 0; !ready(); i++) {
      assert.ok(i < 500, seen.slice(-800));
      await new Promise((done) => setTimeout(done, 20));
    }
  };
  const session = shell({ repo: folder, input, output, config: () => config, adapters: () => ({ fake }) });
  await until(() => seen.includes("the critters type"));

  input.write("tidy up\n");
  await until(() => seen.includes("Run this command?"));
  // The file is already in your folder; the command waits.
  assert.ok(existsSync(join(folder, "1.md")));
  assert.ok(!existsSync(join(folder, "made-1")));
  input.write("2");
  await until(() => existsSync(join(folder, "made-1")) && requests.length === 2);
  assert.equal(requests[0].cwd, folder);
  assert.equal(requests[0].role, "work");
  assert.equal(requests[0].shell, false);
  assert.equal(requests[1].sessionId, "s1");
  await until(() => seen.includes("All done here."));

  await new Promise((done) => setTimeout(done, 200));
  seen = "";
  input.write("again\n");
  await until(() => seen.includes("Run this command?"));
  input.write("1");
  await until(() => requests.length === 4);
  assert.ok(!existsSync(join(folder, "made-3")));
  assert.match(requests[3].prompt, /declined/);

  await new Promise((done) => setTimeout(done, 200));
  input.write("/exit\n");
  await session;
});
