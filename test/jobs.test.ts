import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { Jobs } from "../src/jobs.ts";

const slowOnes = async (command: string) => {
  if (command.startsWith("slow")) await wait(200);
  return `$ ${command}`;
};

test("a quick command is answered at once", async () => {
  const jobs = new Jobs(slowOnes, 1000, () => assert.fail("nothing should move"));
  assert.equal(await jobs.start(["a", "b"]), "$ a\n\n$ b");
  assert.equal(jobs.busy, false);
});

test("a slow command moves to the background, and the order is kept", async () => {
  const moved: string[] = [];
  const jobs = new Jobs(slowOnes, 20, (command) => moved.push(command));
  const first = await jobs.start(["a", "slow install", "test"]);
  assert.match(first, /^\$ a\n\nStill running in the background: slow install/);
  assert.deepEqual(moved, ["slow install"]);
  assert.equal(jobs.busy, true);
  assert.equal(await jobs.wait(), "$ slow install\n\n$ test");
  assert.equal(jobs.busy, false);
});

test("stopping starts nothing further", async () => {
  const jobs = new Jobs(slowOnes, 20, () => {});
  await jobs.start(["slow one", "never"]);
  jobs.stop();
  assert.equal(await jobs.wait(), "$ slow one");
});
