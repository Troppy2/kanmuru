// Renders media/chat.html with sample messages and screenshots it with headless Edge.
// node preview.cjs  ->  .preview/<state>-<theme>-<width>.png
const { readFileSync, writeFileSync, mkdirSync, existsSync } = require("node:fs");
const { join } = require("node:path");
const { execFileSync } = require("node:child_process");

const here = __dirname;
const out = join(here, ".preview");
mkdirSync(out, { recursive: true });
const edge = ["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Microsoft/Edge/Application/msedge.exe"].find(existsSync);
if (!edge) throw new Error("Edge not found");

const THEMES = {
  dark: { fg: "#cccccc", bg: "#1e1e1e", faint: "#9d9d9d", input: "#313131", border: "#3c3c3c", code: "#2b2b2b", btn: "#0078d4", btnFg: "#ffffff", list: "#2a2d2e", sel: "#04395e" },
  light: { fg: "#3b3b3b", bg: "#f8f8f8", faint: "#717171", input: "#ffffff", border: "#cecece", code: "#ececec", btn: "#005fb8", btnFg: "#ffffff", list: "#e8e8e8", sel: "#cce4f7" },
};

const hello = { type: "hello", commands: [{ name: "help", hint: "What Kanmuru can do" }, { name: "mode", hint: "What a goal does", needsArgs: true }, { name: "loop", hint: "Keep working until a goal is met", needsArgs: true }, { name: "model", hint: "Who plays which part" }, { name: "mcp", hint: "MCP servers and their tools" }, { name: "take", hint: "Merge the run into your branch" }], modes: ["build", "plan", "solo"], profiles: ["default"] };
const said = (text) => ({ type: "said", text });
const now = (over = {}) => ({ type: "now", mode: "build", lead: "opus", running: false, agents: [], tasks: [], ...over });

const DIFF = "--- a/src/greet.ts\n+++ b/src/greet.ts\n@@ -1,4 +1,5 @@\n export function greet(name: string) {\n-  return 'hi ' + name;\n+  const who = name.trim() || 'friend';\n+  return `Hi, ${who}!`;\n }\n";

const STATES = {
  palette: [hello, now(), { type: "editor", file: "src/greet.ts" }, { type: "click", id: "slash" }],
  plus: [hello, now(), { type: "editor", file: "src/greet.ts" }, { type: "click", id: "attach" }],
  attached: [hello, now({ running: true, since: Date.now() - 9000, tokens: 2100 }), said("Fix the header"), { type: "pictures" }],
  "palette-typed": [hello, now(), { type: "type", text: "/m" }],
  empty: [hello, now(), { type: "sessions", items: [
    { id: "s1", title: "Make greet() handle empty names", updated: Date.now() - 20000, mode: "build" },
    { id: "s2", title: "Why does the build take four minutes on CI?", updated: Date.now() - 60000 * 14, mode: "plan" },
    { id: "s3", title: "Rename config loader and update every call site in src", updated: Date.now() - 3600000 * 5, mode: "solo" },
  ] }],
  "empty-new": [hello, now()],
  tools: [
    hello, now(), said("Make greet() handle empty names and run the tests"),
    { type: "log", text: "planning with opus" },
    { type: "log", text: "planned 1: Handle empty names in greet()" },
    { type: "log", text: "task 1 on sonnet: Handle empty names in greet()" },
    { type: "log", text: "task 1 -> task 2: the helper is in src/greet.ts" },
    { type: "tool", id: "t1", name: "Read", input: { file_path: "src/greet.ts" }, status: "ok", output: "export function greet(name: string) {\n  return 'hi ' + name;\n}" },
    { type: "tool", id: "t2", name: "Edit", input: { file_path: "src/greet.ts" }, status: "ok", diff: DIFF },
    { type: "tool", id: "t3", name: "Bash", input: { command: "npm test -- --reporter dot" }, status: "error", output: "> test\n> node --test\n\n✖ greet handles empty (2ms)\n  AssertionError: expected 'Hi, friend!'\n  at test/greet.test.ts:8\n\n1 failing" },
    { type: "tool", id: "t4", name: "Grep", input: { pattern: "greet\\(" }, status: "running" },
    { type: "log", text: "task 1 not accepted: the test still fails" },
    { type: "log", text: "task 2 done" },
    now({ running: true, since: Date.now() - 42000, tokens: 12800 }),
  ],
  answer: [
    hello, now(), said("What does greet do?"),
    { type: "answer", text: "It returns a greeting.\n\n- Trims the name\n- Falls back to `friend`\n\n```ts\ngreet('  ') // 'Hi, friend!'\n```" },
    { type: "summary", status: "finished", tasks: [{ id: 1, title: "Fix greet", status: "done" }], seconds: 64, tokens: 23100, cost: 0.041, files: ["src/greet.ts"], isGit: true, branch: "kanmuru/greet" },
  ],
  ask: [
    hello, now({ running: true, since: Date.now() - 5000, tokens: 900 }), said("Clean the build folder"),
    { type: "tool", id: "b1", name: "Bash", input: { command: "rm -rf dist && npm run build" }, status: "running" },
    { type: "ask", id: "q1", header: "Run a command?", question: "Kanmuru wants to run this in your folder.", command: "rm -rf dist && npm run build", options: [{ label: "Allow once" }, { label: "Always allow", description: "for npm run build" }, { label: "Deny" }], multi: false },
  ],
  "ask-path": [
    hello, now({ running: true, since: Date.now() - 5000, tokens: 900 }), said("Tidy the config"),
    { type: "ask", id: "q2", header: "Edit a file?", question: "Kanmuru wants to write outside the project.", path: "C:/Users/me/.config/kanmuru/settings.json", options: [{ label: "Allow once" }, { label: "Deny" }], multi: false },
  ],
};

STATES.changes = [...STATES.tools, { type: "tool", id: "t9", name: "Write", input: { file_path: "test/greet.test.ts" }, status: "ok", diff: "@@ -0,0 +1,3 @@\n+import { greet } from '../src/greet.ts';\n+test('empty', () => greet(''));\n+// done" }, { type: "summary", status: "finished", tasks: [{ id: 1, title: "Fix greet", status: "done" }], seconds: 64, tokens: 23100, cost: 0.041, files: ["src/greet.ts", "README.md"], isGit: true, branch: "kanmuru/greet-empty-names" }, { type: "click", id: "changes" }];

const SESSIONS = { type: "sessions", items: [
  { id: "s1", title: "Make greet() handle empty names", updated: Date.now() - 20000, mode: "build" },
  { id: "s2", title: "Why does the build take four minutes on CI?", updated: Date.now() - 60000 * 14, mode: "plan" },
  { id: "s4", title: "Port the settings page to the new form library and keep every validation rule", updated: Date.now() - 86400000 * 2, mode: "solo" },
  { id: "s5", title: "Flaky upload test", updated: Date.now() - 86400000 * 20, mode: "build" },
] };
STATES.history = [hello, now(), SESSIONS, { type: "click", id: "history" }, { type: "hover", selector: ".session-row" }];
STATES["history-rename"] = [hello, now(), SESSIONS, { type: "click", id: "history" }, { type: "click-sel", selector: ".session-row .icon" }];
STATES.transcript = [hello, now(), SESSIONS, { type: "transcript", id: "s1", items: STATES.tools.filter((m) => !["hello", "now"].includes(m.type)) }];

const AGENTS = [
  { key: "1", since: Date.now() - 98000, role: "work", model: "sonnet", title: "Handle empty names in greet()", doing: "npm test -- --reporter dot", lines: ["Read src/greet.ts", "Edit src/greet.ts", "$ npm test", "✖ greet handles empty", "Edit src/greet.ts"], running: true, tokens: 18400 },
  { key: "2", since: Date.now() - 41000, role: "work", model: "haiku", title: "Add a test for empty names", doing: "writing test/greet.test.ts", lines: [], running: true, tokens: 5200 },
  { key: "c", since: Date.now() - 300000, ended: Date.now() - 200000, role: "check", model: "deepseek-v3", title: "Review the plan", lines: ["Plan looks fine."], running: false, ok: true },
];
STATES.agents = [hello, said("Make greet() handle empty names"), now({ running: true, since: Date.now() - 120000, tokens: 158000, agents: AGENTS }), { type: "click", id: "agents" }];
STATES.agent = [hello, said("Make greet() handle empty names"), now({ running: true, since: Date.now() - 120000, tokens: 158000, agents: AGENTS }), { type: "click", id: "agents" }, { type: "click-sel", selector: ".agent-row.running" }];

STATES.settings = [hello, now(), { type: "click", id: "settings" }];
STATES.ghost = [hello, now(), { type: "type", text: "/mo" }];
STATES["ghost-arg"] = [hello, now(), { type: "type", text: "/mode p" }];
STATES["ghost-usage"] = [hello, now(), { type: "type", text: "/loop " }];

STATES.filediff = [...STATES.changes.slice(0, -1), { type: "click", id: "changes" }, { type: "click-sel", selector: ".sheet-files .filehead" }];

const stub = (messages) => `
<script>
  window.acquireVsCodeApi = () => ({ postMessage() {}, getState() { return undefined; }, setState() {} });
  window.addEventListener("load", () => {
    for (const m of ${JSON.stringify(messages)}) {
      if (m.type === "click") setTimeout(() => document.getElementById(m.id).click(), 120);
      else if (m.type === "type") setTimeout(() => { const i = document.getElementById("input"); i.value = m.text; i.dispatchEvent(new Event("input")); }, 50);
      else if (m.type === "click-sel") setTimeout(() => document.querySelector(m.selector).click(), 250);
      else if (m.type === "hover") setTimeout(() => document.querySelector(m.selector)?.focus(), 250);
      else if (m.type === "pictures") setTimeout(async () => {
        const blob = await (await fetch(document.querySelector("#empty img").src)).blob();
        const png = await new Promise((done) => { const c = document.createElement("canvas"); c.width = 64; c.height = 48; const g = c.getContext("2d"); g.fillStyle = "#3a6"; g.fillRect(0, 0, 64, 48); g.fillStyle = "#fd5"; g.fillRect(10, 10, 30, 20); c.toBlob(done, "image/png"); });
        const t = new DataTransfer();
        t.items.add(new File([png], "a.png", { type: "image/png" }));
        t.items.add(new File([png], "b.png", { type: "image/png" }));
        window.dispatchEvent(new DragEvent("drop", { dataTransfer: t, cancelable: true }));
      }, 50);
      else window.postMessage(m, "*");
    }
  });
</script>`;

const css = readFileSync(join(here, "media", "chat.css"), "utf8");
const js = readFileSync(join(here, "media", "critters.js"), "utf8") + "\n" + readFileSync(join(here, "media", "chat.js"), "utf8");
const icon = "data:image/svg+xml;base64," + readFileSync(join(here, "media", "icon.svg")).toString("base64");

function page(state, theme, width) {
  const t = THEMES[theme];
  const vars = `html{--vscode-foreground:${t.fg};--vscode-descriptionForeground:${t.faint};--vscode-input-background:${t.input};--vscode-input-foreground:${t.fg};--vscode-widget-border:${t.border};--vscode-textCodeBlock-background:${t.code};--vscode-button-background:${t.btn};--vscode-button-foreground:${t.btnFg};--vscode-list-hoverBackground:${t.list};--vscode-list-activeSelectionBackground:${t.sel};--vscode-font-family:'Segoe UI',sans-serif;--vscode-font-size:13px;--vscode-editor-font-family:Consolas,monospace;overflow:hidden}body{background:${t.bg}!important}`;
  return readFileSync(join(here, "media", "chat.html"), "utf8")
    .replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, "")
    .replace(/<link rel="stylesheet"[^>]*>/, () => `<style>${css}\n${vars}</style>`)
    .replaceAll("{{icon}}", icon)
    .replace(/<script nonce[^>]*critters[^>]*><\/script>/, "").replace(/<script nonce[^>]*><\/script>/, () => `${stub(STATES[state])}<script>${js}</script>`)
    .replace("<body>", `<body class="vscode-${theme}">`);
}

const only = process.argv[2];
for (const state of Object.keys(STATES)) {
  if (only && !state.startsWith(only)) continue;
  for (const theme of Object.keys(THEMES)) {
    for (const width of [320, 600]) {
      const inner = join(out, `${state}-${theme}-${width}.inner.html`);
      writeFileSync(inner, page(state, theme, width));
      // Headless Edge will not make a window narrower than ~500px, so the page sits in a frame of the exact width.
      const file = join(out, `${state}-${theme}-${width}.html`);
      writeFileSync(file, `<!doctype html><body style="margin:0;background:${THEMES[theme].bg}"><iframe src="${state}-${theme}-${width}.inner.html" style="border:0;width:${width}px;height:720px;display:block"></iframe></body>`);
      const png = join(out, `${state}-${theme}-${width}.png`);
      execFileSync(edge, ["--headless", "--disable-gpu", "--hide-scrollbars", `--window-size=${width},720`, "--virtual-time-budget=1500", `--screenshot=${png}`, `file:///${file.replaceAll("\\", "/")}`], { stdio: "ignore" });
      console.log(png);
    }
  }
}
