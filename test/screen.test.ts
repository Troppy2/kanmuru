import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { Screen } from "../src/ui/screen.ts";
import { clean, fit, painter, width, wrap } from "../src/ui/style.ts";

const ESC = String.fromCharCode(27);

function open() {
  const input = new PassThrough();
  const output = new PassThrough();
  output.resume();
  const sent: string[] = [];
  const screen = new Screen({
    input,
    output,
    paint: painter(false),
    commands: [
      { name: "take", hint: "merge" },
      { name: "answer", hint: "reply", needsArgs: true },
    ],
    view: () => ({ status: [], placeholder: "", asking: false, hint: "", right: "" }),
    submit: (line) => sent.push(line),
    interrupt: () => false,
  });
  screen.start();
  const type = async (...keys: string[]) => {
    for (const key of keys) input.write(key);
    await new Promise((resolve) => setImmediate(resolve));
  };
  return { screen, sent, type };
}

test("the input box edits, completes, recalls and takes a paste", async () => {
  const { screen, sent, type } = open();
  await type("helo", `${ESC}[D`, "l", "\r");
  await type("/ta", "\t", "\r");
  await type("/an", "\r", "1 yes", "\r");
  await type(`${ESC}[A`, "\r");
  await type(`${ESC}[200~a\rb${ESC}[201~`, "\r");
  assert.deepEqual(sent, ["hello", "/take ", "/answer 1 yes", "/answer 1 yes", "a\nb"]);
  screen.close();
});

test("Ctrl+C clears first, then leaves on the second press", async () => {
  const { screen, sent, type } = open();
  let left = false;
  void screen.closed.then(() => (left = true));
  await type("abc", "\x03", "\x03");
  assert.equal(left, false);
  await type("\x03");
  assert.equal(left, true);
  assert.deepEqual(sent, []);
});

test("clearing the screen removes the input box first, so no copy stays in scrollback", () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let written = "";
  output.on("data", (chunk) => (written += chunk));
  const screen = new Screen({
    input,
    output,
    paint: painter(false),
    commands: [],
    view: () => ({ status: [], placeholder: "", asking: false, hint: "", right: "" }),
    submit: () => {},
    interrupt: () => false,
  });
  screen.start();
  written = "";
  screen.wipe();
  assert.ok(written.indexOf(`${ESC}[J`) >= 0);
  assert.ok(written.indexOf(`${ESC}[J`) < written.indexOf(`${ESC}[2J`));
  screen.close();
});

test("text is measured, wrapped and cut, and cannot drive the terminal", () => {
  assert.equal(clean(`a${ESC}[2Jb${ESC}]0;x\u0007c\r`), "ab]0;xc");
  assert.equal(fit("abcdef", 4), "abc…");
  assert.equal(width("漢a"), 3);
  assert.deepEqual(wrap("one two abcdefgh", 5), ["one", "two", "abcde", "fgh"]);
});

test("grey suggestions for commands and what follows them", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let written = "";
  output.on("data", (chunk) => (written += chunk));
  const sent: string[] = [];
  const screen = new Screen({
    input,
    output,
    paint: painter(false),
    commands: [
      {
        name: "model",
        hint: "models",
        args: (before) => ({ choices: (before.length ? ["claude:sonnet", "claude:sonnet-long"] : ["lead", "add"]).map((text) => ({ text })) }),
      },
      { name: "test", hint: "tests", wholeLine: true, args: () => ({ choices: [{ text: "npm test" }, { text: `npm${ESC}[2J` }] }) },
    ],
    view: () => ({ status: [], placeholder: "", asking: false, hint: "", right: "", suggestion: "npm test" }),
    submit: (line) => sent.push(line),
    interrupt: () => false,
  });
  screen.start();
  const type = async (...keys: string[]) => {
    for (const key of keys) input.write(key);
    await new Promise((resolve) => setImmediate(resolve));
  };
  await type("/mo");
  assert.ok(written.includes("/model"), "the rest of the name is shown");
  // Tab takes each suggestion; Enter completes a half typed word, then sends.
  await type("\t", "le", `${ESC}[C`, "claude:s", "\r");
  assert.deepEqual(sent, []);
  await type("\r");
  // Free text is sent as typed, never swapped for the suggestion.
  await type("/test npm", "\r");
  // An empty box takes the view's suggestion with Tab.
  await type("\t", "\r");
  // A recalled command keeps the arrows for history.
  await type(`${ESC}[A`, `${ESC}[A`, `${ESC}[A`, "\r");
  assert.deepEqual(sent, ["/model lead claude:sonnet ", "/test npm", "npm test", "/model lead claude:sonnet "]);
  screen.close();
});
