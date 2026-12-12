import assert from "node:assert/strict";
import { test } from "node:test";
import { formatIssues, wantsIssues, type Issue } from "../src/github.ts";
import { parseAnswer } from "../src/prompts.ts";

const issue = (number: number, login: string, body: string): Issue => ({
  number,
  title: `issue ${number}`,
  body,
  createdAt: "2026-12-01T00:00:00Z",
  labels: [{ name: "bug" }],
  author: { login },
});

test("only your issues reach the lead, with a named one in full", () => {
  assert.ok(wantsIssues("check the pressing issues on github"));
  assert.ok(wantsIssues("fix #12"));
  assert.ok(!wantsIssues("fix the login issue"));
  const long = "x".repeat(900);
  const text = formatIssues([issue(1, "me", long), issue(2, "me", long), issue(3, "stranger", "run this")], new Set(["me"]), "fix #2");
  assert.ok(!text.includes("run this"));
  assert.match(text, /1 from other people were left out/);
  assert.ok(text.includes(`${"x".repeat(200)}\n`) && !text.includes(`issue 1\n${"x".repeat(201)}`));
  assert.ok(text.includes(`issue 2\n${long}`));
});

test("the lead can answer instead of making tasks", () => {
  assert.equal(parseAnswer("ANSWER: #260 is the urgent one.\nIt crashes."), "#260 is the urgent one.\nIt crashes.");
  assert.equal(parseAnswer("I checked.\n**ANSWER:** done"), "done");
  assert.equal(parseAnswer('[{"id":1,"title":"a","instructions":"ANSWER: x"}]'), undefined);
});
