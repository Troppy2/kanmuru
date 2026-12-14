// The panel. Everything from a model or a file is put on screen as text, never as markup.
(() => {
  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);
  const input = $("input");

  let hello = { commands: [], modes: ["build"], profiles: [] };
  let now = { mode: "build", running: false, agents: [], tasks: [] };
  let question; // the one waiting for you: { id, options, multi, at, chosen }
  let pictures = []; // { type, data, url }
  let sent = []; // those that went with the last request, to show beside it
  let editor; // the file in front of you
  let useEditor = true;
  let menu = { items: [], entries: [], at: 0 };
  let history = [];
  let back = 0;
  let verb = "";
  let shownId; // current conversation ID for draft persistence

  /* ---------- draft persistence ---------- */

  const MAX_DRAFT_SIZE = 100 * 1024; // 100 KB

  function loadDraft(id) {
    if (!id) return undefined;
    try {
      const state = vscode.getState();
      const drafts = state?.drafts;
      if (!drafts || typeof drafts !== "object") return undefined;
      const draft = drafts[id];
      if (typeof draft !== "string") return undefined;
      if (draft.length > MAX_DRAFT_SIZE) return undefined;
      return draft;
    } catch {
      return undefined;
    }
  }

  let saveTimeout;
  function saveDraft(id, value) {
    if (!shownId) return;
    clearTimeout(saveTimeout);
    saveTimeout = setTimeout(() => {
      if (!shownId) return;
      if (value.length > MAX_DRAFT_SIZE) return;
      try {
        const state = vscode.getState() || {};
        const drafts = { ...state.drafts, [id]: value };
        vscode.setState({ ...state, drafts });
      } catch {
        // Typing should never throw
      }
    }, 300);
  }

  const arrow = document.querySelector("#send svg").cloneNode(true);
  const VERBS = ["Zooming", "Scurrying", "Noodling", "Pondering", "Tinkering", "Sparking", "Rummaging", "Herding critters"];

  /* ---------- small helpers ---------- */

  function el(tag, attributes = {}, ...children) {
    const node = document.createElement(tag);
    for (const [name, value] of Object.entries(attributes)) {
      if (name === "class") node.className = value;
      else if (name.startsWith("on")) node.addEventListener(name.slice(2), value);
      else node.setAttribute(name, value);
    }
    node.append(...children.filter((child) => child !== undefined && child !== false));
    return node;
  }

  /** A 16px line icon from a fixed path; never built from model text. */
  function icon(d) {
    const NS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(NS, "svg");
    svg.setAttribute("viewBox", "0 0 16 16");
    svg.setAttribute("aria-hidden", "true");
    const path = document.createElementNS(NS, "path");
    path.setAttribute("d", d);
    path.setAttribute("fill", "none");
    path.setAttribute("stroke", "currentColor");
    path.setAttribute("stroke-width", "1.3");
    path.setAttribute("stroke-linecap", "round");
    path.setAttribute("stroke-linejoin", "round");
    svg.append(path);
    return svg;
  }
  const ICONS = {
    upload: "M8 10.5V2.5M4.5 6 8 2.5 11.5 6M2.5 13.5h11",
    file: "M4 1.5h5l3 3v10H4zM9 1.5v3h3",
    image: "M2.5 3.5h11v9h-11zM2.5 10.5l3-3 3 3 2-2 3 3M10.5 6.2h.01",
    branch: "M5 2.5v11M5 13.5a1.5 1.5 0 1 0 0-.01M11 2.5a1.5 1.5 0 1 0 0 .01M11 4c0 3-6 3-6 6",
  };

  /* ---------- critters: the same pixel art as the terminal ---------- */

  const CRITTERS = window.KANMURU_CRITTERS ?? { art: {}, palette: {}, cast: [], spares: [] };

  /** The same model always gets the same creature, as in src/ui/mascots.ts. */
  function mascotFor(model = "") {
    const name = String(model).toLowerCase();
    const known = CRITTERS.cast.find(([match]) => name.includes(match));
    if (known) return { art: known[1], rgb: known[2] };
    let hash = 0;
    for (const char of name) hash = (hash * 31 + char.codePointAt(0)) >>> 0;
    return { art: CRITTERS.spares[hash % CRITTERS.spares.length], rgb: [242, 184, 198] };
  }

  function shades([r, g, b]) {
    const dim = (by) => `rgb(${[r, g, b].map((v) => Math.round(v * by)).join(",")})`;
    const pale = (by) => `rgb(${[r, g, b].map((v) => Math.round(v + (255 - v) * by)).join(",")})`;
    return { "#": dim(0.7), d: dim(0.7), D: dim(0.82), m: dim(0.96), l: pale(0.5), b: pale(0.5), w: pale(0.75), k: dim(0.48), e: dim(0.48), n: dim(0.48) };
  }

  /** A sprite on a canvas, `scale` screen pixels per art pixel. */
  function sprite(name, scale = 2, tint, flip = false) {
    const rows = CRITTERS.art[name] ?? [];
    const width = Math.max(0, ...rows.map((row) => row.length));
    const canvas = document.createElement("canvas");
    canvas.width = width * scale;
    canvas.height = rows.length * scale;
    canvas.className = "sprite";
    canvas.setAttribute("aria-hidden", "true");
    const g = canvas.getContext("2d");
    const palette = tint ? { ...CRITTERS.palette, ...shades(tint) } : CRITTERS.palette;
    rows.forEach((row, y) => [...row].forEach((ch, x) => {
      const color = palette[ch];
      if (!color) return;
      g.fillStyle = color;
      g.fillRect((flip ? width - 1 - x : x) * scale, y * scale, scale, scale);
    }));
    return canvas;
  }

  const critterFor = (model, scale = 2) => {
    const m = mascotFor(model);
    return sprite(m.art, scale, m.art === "kanmuru" ? undefined : m.rgb);
  };

  /** `code`, **bold**, as nodes. */
  function inline(text) {
    return text.split(/(`[^`]+`|\*\*[^*]+\*\*)/).map((part) => {
      if (part.startsWith("`") && part.endsWith("`") && part.length > 2) return el("code", {}, part.slice(1, -1));
      if (part.startsWith("**") && part.endsWith("**") && part.length > 4) return el("strong", {}, part.slice(2, -2));
      return part;
    });
  }

  /** Enough markdown for a model's reply: code blocks, headings, lists, paragraphs. */
  function markdown(text) {
    const out = document.createDocumentFragment();
    const lines = text.split("\n");
    let list;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.trimStart().startsWith("```")) {
        const code = [];
        while (++i < lines.length && !lines[i].trimStart().startsWith("```")) code.push(lines[i]);
        out.append(el("pre", {}, el("code", {}, code.join("\n"))));
        list = undefined;
        continue;
      }
      const item = /^\s*(?:([-*])|\d+\.)\s+(.*)/.exec(line);
      if (item) {
        const tag = item[1] ? "UL" : "OL";
        if (list?.tagName !== tag) out.append((list = el(tag.toLowerCase())));
        list.append(el("li", {}, ...inline(item[2])));
        continue;
      }
      list = undefined;
      const heading = /^(#{1,6})\s+(.*)/.exec(line);
      if (heading) out.append(el(heading[1].length < 3 ? "h3" : "h4", {}, ...inline(heading[2])));
      else if (line.trim()) out.append(el("p", {}, ...inline(line)));
    }
    return out;
  }

  const clock = (ms) => {
    const s = Math.max(0, Math.round(ms / 1000));
    return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
  };
  const count = (n) => (n < 1000 ? String(n) : n < 1e6 ? `${(n / 1000).toFixed(1)}k` : `${(n / 1e6).toFixed(1)}M`);

  /** Keeps the view at the bottom, unless you scrolled up to read. */
  function follow(change) {
    const scroll = $("scroll");
    const stuck = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 40;
    change();
    if (stuck) scroll.scrollTop = scroll.scrollHeight;
  }

  function add(node) {
    follow(() => {
      $("empty").hidden = true;
      $("log").append(node);
    });
    return node;
  }
  const row = (kind, ...children) => add(el("div", { class: `row ${kind}` }, ...children));

  /* ---------- what Kanmuru says ---------- */

  const TONES = { warn: "warn", stop: "warn", done: "done" };

  function logTone(line) {
    if (/ done$|^goal met/.test(line)) return "done";
    if (/failed|could not|not accepted|stopped:/.test(line)) return "bad";
    if (/waiting for you|went quiet|limit/.test(line)) return "warn";
    return "log";
  }


  /** The engine's log shorthand, rewritten as a plain sentence. Unknown lines just get a capital and a full stop. */
  const PHRASES = [
    [/^planning with (.+)$/, (m) => `Planning with ${m[1]}`],
    [/^planning: (\d+) tasks?$/, (m) => `Planning ${m[1]} task${m[1] === "1" ? "" : "s"}`],
    [/^planned (\S+): (.+)$/, (m) => `Added task ${m[1]}: ${m[2]}`],
    [/^task (\S+) on (\S+): (.+)$/, (m) => `${m[2]} started task ${m[1]}: ${m[3]}`],
    [/^task (\S+) done$/, (m) => `Task ${m[1]} is done`],
    [/^task (\S+) failed: (.+)$/, (m) => `Task ${m[1]} failed: ${m[2]}`],
    [/^task (\S+) not accepted: (.+)$/, (m) => `Task ${m[1]} needs another try: ${m[2]}`],
    [/^task (\S+) is waiting for you: (.+)$/, (m) => `Task ${m[1]} needs your answer: ${m[2]}`],
    [/^task (\S+) moves up to (.+)$/, (m) => `Task ${m[1]} moves up to ${m[2]}`],
    [/^task (\S+) asks the lead: (.+)$/, (m) => `Task ${m[1]} asked the lead: ${m[2]}`],
    [/^task (\S+) -> task (\S+): (.+)$/, (m) => `Task ${m[1]} told task ${m[2]}: ${m[3]}`],
    [/^task (\S+): got your answer$/, (m) => `Task ${m[1]} got your answer`],
    [/^task (\S+): message limit reached$/, (m) => `Task ${m[1]} hit its message limit`],
    [/^task (\S+): moved to the background: (.+)$/, (m) => `Task ${m[1]} moved a slow command to the background: ${m[2]}`],
    [/^task (\S+): (\S+) and (\S+) are racing$/, (m) => `${m[2]} and ${m[3]} are racing on task ${m[1]}`],
    [/^task (\S+): (\S+) wins$/, (m) => `${m[2]} won task ${m[1]}`],
    [/^task (\S+): neither got there, carrying on the usual way$/, (m) => `Neither model finished task ${m[1]}, so it carries on the usual way`],
    [/^task (\S+): (\S+) dropped out: (.+)$/, (m) => `${m[2]} dropped out of task ${m[1]}: ${m[3]}`],
    [/^task (\S+): (\S+) could not run: (.+)$/, (m) => `${m[2]} could not run task ${m[1]}: ${m[3]}`],
    [/^loop round (\d+): checking whether the goal is met$/, (m) => `Round ${m[1]}: checking whether the goal is met`],
    [/^goal met: (.+)$/, (m) => `Goal met: ${m[1]}`],
    [/^stopped: (.+)$/, (m) => `Stopped: ${m[1]}`],
  ];

  function sentence(line) {
    const text = line.trim();
    for (const [pattern, say] of PHRASES) {
      const m = pattern.exec(text);
      if (m) return finish(say(m));
    }
    return finish(text);
  }

  function finish(text) {
    if (!text) return text;
    const first = /^[a-z]/.test(text) ? text[0].toUpperCase() + text.slice(1) : text;
    return /[.!?…:]$/.test(first) ? first : `${first}.`;
  }

  function summary(s) {
    const good = s.status === "finished" && s.tasks.every((t) => t.status === "done");
    if (s.answer) {
      row("answer", markdown(s.answer));
      return;
    }
    const done = s.tasks.filter((t) => t.status === "done").length;
    const title = good ? "Nailed it." : s.status === "stopped" ? "Stopped." : "Almost. Needs you.";
    const totals = [`${done} of ${s.tasks.length} done`, s.seconds === undefined ? "" : clock(s.seconds * 1000), `${count(s.tokens)} tokens`, `$${s.cost.toFixed(3)}`];
    const card = el("div", { class: "card" }, el("h4", {}, title), el("div", { class: "totals" }, totals.filter(Boolean).join(" · ")));
    if (s.stopReason) card.append(el("div", { class: "totals" }, s.stopReason));
    if (s.done) card.append(el("p", {}, s.done));
    for (const task of s.tasks.filter((t) => t.status === "waiting" || t.status === "failed")) {
      const reply = el("input", { placeholder: `Your answer to task ${task.id}`, "aria-label": `Answer task ${task.id}` });
      const sendReply = () => reply.value.trim() && submit(`/answer ${task.id} ${reply.value.trim()}`);
      reply.addEventListener("keydown", (event) => event.key === "Enter" && sendReply());
      card.append(el("p", {}, el("b", {}, `${task.id}. ${task.title}`)), el("pre", {}, task.question ?? ""), el("div", { class: "reply" }, reply, el("button", { class: "primary", onclick: sendReply }, "Send")));
    }
    if (s.files.length) {
      card.append(el("div", { class: "files" }, ...s.files.map((file) => fileRow(file, s.run))));
    }
    if (done && s.isGit && s.branch) card.append(el("button", { class: "primary", onclick: () => submit("/take") }, "Merge into my branch"));
    add(card);
  }


  /* ---------- tool calls: a dot, the name and its main argument, the output folded underneath ---------- */

  const toolRows = new Map();

  let root = ""; // the project folder, to show paths relative to it

  /** A path inside the project, written relative to it. */
  function short(text) {
    if (!root || typeof text !== "string") return text;
    const norm = (p) => p.replaceAll("\\", "/").replace(/\/+$/, "");
    const base = norm(root);
    const value = norm(text);
    if (value.toLowerCase() === base.toLowerCase()) return ".";
    if (value.toLowerCase().startsWith(`${base.toLowerCase()}/`)) return value.slice(base.length + 1);
    return [`${root}\\`, `${root}/`].reduce((out, prefix) => out.split(prefix).join(""), text).split(root).join(".");
  }

  function toolArg(name, input) {
    if (input == null) return "";
    if (typeof input !== "object") return short(String(input));
    const key = ["command", "file_path", "filePath", "path", "pattern", "url", "query", "description"].find((k) => typeof input[k] === "string");
    const text = key ? short(input[key]) : JSON.stringify(input);
    return text.length > 80 ? `${text.slice(0, 79)}…` : text;
  }

  const toolName = (name) => String(name ?? "Tool").replace(/^[a-z]/, (c) => c.toUpperCase());

  function diffView(diff) {
    const lines = String(diff).replace(/\n+$/, "").split("\n");
    let added = 0, removed = 0;
    const body = el("pre", { class: "diff" });
    for (const line of lines) {
      if (/^(\+\+\+|---|diff |index )/.test(line)) continue;
      const kind = line.startsWith("@@") ? "hunk" : line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : "ctx";
      if (kind === "add") added++;
      if (kind === "del") removed++;
      body.append(el("span", { class: kind }, `${line}\n`));
    }
    return { body, added, removed };
  }

  function tool(message) {
    let entry = toolRows.get(message.id);
    if (!entry) {
      const head = el("div", { class: "tool-head" }, el("b", {}, toolName(message.name)), el("span", { class: "arg" }));
      const out = el("div", { class: "tool-out" });
      entry = { row: row("tool busy", head, out), arg: head.lastChild, out };
      toolRows.set(message.id, entry);
    }
    follow(() => {
      const arg = toolArg(message.name, message.input);
      entry.arg.textContent = arg ? `(${arg})` : "";
      entry.row.className = `row tool ${message.status === "running" ? "busy" : message.status === "ok" ? "done" : "bad"}`;
      const parts = [];
      if (message.diff) {
        const { body, added, removed } = diffView(message.diff);
        const file = message.input?.file_path ?? message.input?.path;
        if (message.status !== "running" && file && !entry.counted) {
          entry.counted = true;
          fileDiffs.set(String(file), [fileDiffs.get(String(file)), String(message.diff)].filter(Boolean).join("\n"));
          noteChange(String(file), added, removed);
        }
        parts.push(el("div", { class: "doing" }, `Added ${added} line${added === 1 ? "" : "s"}, removed ${removed}`), body);
      }
      if (message.output) {
        // One line under the call, as a terminal would show it; the rest opens on a click.
        const text = short(String(message.output).replace(/\s+$/, ""));
        const lines = text.split("\n");
        const first = lines[0].length > 100 ? `${lines[0].slice(0, 99)}…` : lines[0];
        if (lines.length === 1 && lines[0].length <= 100) parts.push(el("div", { class: "doing" }, first));
        else {
          const was = entry.out.querySelector("details")?.open;
          const more = el("details", {}, el("summary", { class: "doing" }, first, lines.length > 1 ? el("span", { class: "more" }, ` +${lines.length - 1} line${lines.length === 2 ? "" : "s"}`) : undefined), el("pre", { class: "out" }, text));
          if (was || message.status === "error") more.open = true;
          parts.push(more);
        }
      } else if (message.status === "running" && !message.diff) parts.push(el("div", { class: "doing" }, "Running…"));
      entry.out.replaceChildren(...parts);
    });
  }

  /* ---------- changed files: each opens to its diff, right here ---------- */

  const fileDiffs = new Map(); // file -> diff text from the tool calls that made it
  const waiting = new Map(); // `${run}|${file}` -> body waiting for the extension's answer

  function fileRow(file, run) {
    const body = el("div", { class: "filediff", hidden: "" });
    const stats = el("span", { class: "stat" });
    const caret = el("span", { class: "ico caret" }, icon("M6 3.5 10.5 8 6 12.5"));
    const head = el("button", { class: "filehead", "aria-expanded": "false", title: `Show the change to ${file}` }, caret, el("span", { class: "fname" }, short(file)), stats);
    const side = el("button", { class: "icon", title: "Open side by side", "aria-label": `Open ${file} side by side`, onclick: () => vscode.postMessage(run === undefined ? { type: "open", file } : { type: "diff", run, file }) }, icon("M2.5 3.5h5v9h-5zM8.5 3.5h5v9h-5z"));
    const show = (diff, note) => {
      const { body: pre, added, removed } = diffView(diff || "");
      stats.replaceChildren(el("span", { class: "plus" }, added ? `+${added}` : ""), el("span", { class: "minus" }, removed ? ` −${removed}` : ""));
      body.replaceChildren(...[note ? el("div", { class: "doing" }, note) : undefined, diff ? pre : el("div", { class: "doing" }, "No changes to show.")].filter(Boolean));
    };
    head.addEventListener("click", () => {
      const open = body.hidden;
      body.hidden = !open;
      head.setAttribute("aria-expanded", String(open));
      head.classList.toggle("open", open);
      if (!open || body.childElementCount) return;
      const known = run === undefined && fileDiffs.get(file);
      if (known) return show(known);
      body.replaceChildren(el("div", { class: "doing" }, "Loading the change…"));
      waiting.set(`${run ?? ""}|${file}`, show);
      vscode.postMessage({ type: "diff-text", run, file });
    });
    if (run === undefined && fileDiffs.get(file)) {
      const { added, removed } = diffView(fileDiffs.get(file));
      stats.replaceChildren(el("span", { class: "plus" }, added ? `+${added}` : ""), el("span", { class: "minus" }, removed ? ` −${removed}` : ""));
    }
    return el("div", { class: "filerow" }, el("div", { class: "filebar" }, head, side), body);
  }

  /* ---------- the live part: agents and tasks ---------- */

  const cards = new Map(); // one per agent call, so what you opened stays open
  let taskCard;

  function agents() {
    for (const agent of now.agents) {
      const key = `${agent.key} ${agent.since}`;
      let card = cards.get(key);
      if (!card) {
        const name = agent.role === "work" ? `Worker ${agent.key}` : agent.role === "plan" ? "Lead" : agent.role === "side" ? `Helper ${agent.key}` : "Critic";
        const summaryLine = el("summary", {}, el("b", {}, name), el("span", { class: "who" }));
        const doing = el("div", { class: "doing" });
        const detail = el("pre");
        const details = el("details", {}, summaryLine, detail);
        card = { row: row("busy", details, doing), who: summaryLine.lastChild, doing, detail };
        cards.set(key, card);
      }
      follow(() => {
        card.who.textContent = `${agent.model} · ${agent.title}`;
        card.doing.textContent = agent.doing || "thinking";
        card.detail.textContent = agent.lines.join("\n");
        card.row.className = `row ${agent.running ? "busy" : agent.ok ? "done" : "bad"}`;
      });
    }
  }

  function tasks() {
    if (!now.tasks.length) return;
    if (!taskCard) taskCard = row("tasks", el("b", {}, "Tasks"), el("ul"));
    const marks = { done: "☒", working: "▸", failed: "✗", waiting: "?", queued: "☐" };
    taskCard.lastChild.replaceChildren(...now.tasks.map((t) => el("li", { class: t.status }, el("span", {}, marks[t.status] ?? "☐"), el("span", {}, `${t.id}. ${t.title}`))));
  }

  function status() {
    $("mode-name").textContent = now.mode;
    $("mode").className = `plain mode ${now.mode}`;
    $("model").textContent = now.lead ?? "";
    $("model").hidden = !now.lead;
    const busy = now.running || now.agents.some((a) => a.running);
    input.placeholder = busy ? "Queue another message…" : "Ask Kanmuru";
    $("focus-hint").hidden = busy;
    $("spinner").hidden = !busy || Boolean(question);
    $("spinner").classList.toggle("link", now.agents.length > 0);
    $("spinner").title = now.agents.length ? "Show the agent map" : "";
    const stopping = now.running && input.value === "";
    $("send").className = stopping ? "stop" : input.value.trim() ? "ready" : "";
    $("send").replaceChildren(stopping ? el("span", { class: "square" }) : arrow.cloneNode(true));
    $("send").title = stopping ? "Stop (Esc)" : "Send (Enter)";
    tick();
  }

  function tick() {
    if ($("spinner").hidden) return;
    $("verb").textContent = now.stopping ? "Stopping…" : `${verb}…`;
    const facts = now.since ? [clock(Date.now() - now.since), `${count(now.tokens)} tokens`] : [];
    $("facts").textContent = `(${[...facts, "esc to stop"].join(" · ")})`;
  }
  setInterval(tick, 500);
  setInterval(() => (verb = VERBS[Math.floor(Math.random() * VERBS.length)]), 6000);

  /* ---------- questions ---------- */

  function ask(message) {
    question = { ...message, at: 0, chosen: new Set() };
    drawQuestion();
    status();
  }

  function answer(value) {
    if (!question) return;
    vscode.postMessage({ type: "answer", id: question.id, value });
    row("note", `${question.header ?? "Question"}: ${value ?? "skipped"}`);
    closeQuestion();
  }

  function closeQuestion() {
    question = undefined;
    $("ask").hidden = true;
    $("composer").hidden = false;
    input.focus();
    status();
  }

  function pick(i) {
    if (!question.multi) return answer(question.options[i].label);
    question.chosen.has(i) ? question.chosen.delete(i) : question.chosen.add(i);
    drawQuestion();
  }

  function confirm() {
    if (!question.multi) return pick(question.at);
    const picked = question.chosen.size ? [...question.chosen].sort() : [question.at];
    answer(picked.map((i) => question.options[i].label).join(", "));
  }

  function drawQuestion() {
    const box = $("ask");
    const own = el("input", { placeholder: question.options.length ? "Or type your own answer" : "Type your answer", "aria-label": "Your answer" });
    own.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.key === "Enter" && own.value.trim()) answer(own.value.trim());
      if (event.key === "Escape") answer(undefined);
    });
    const parts = [
      el("div", { class: "header" }, question.header ?? "Kanmuru asks"),
      el("div", { class: "question" }, question.question),
      question.command ? el("pre", { class: "command" }, el("span", { class: "prompt" }, "$ "), question.command) : undefined,
      question.path ? el("div", { class: "path" }, question.path) : undefined,
      ...question.options.map((option, i) =>
        el("button", { class: `option${i === question.at ? " on" : ""}`, onclick: () => pick(i) },
          el("span", { class: "n" }, question.multi ? (question.chosen.has(i) ? "☒" : "☐") : String(i + 1)),
          el("span", {}, option.label, option.description ? el("em", {}, `  ${option.description}`) : undefined),
        ),
      ),
      question.multi ? el("button", { class: "primary", onclick: confirm }, "Confirm") : undefined,
      el("div", { class: "reply" }, own),
    ];
    // replaceChildren would write the word "undefined" for a part that is not there.
    box.replaceChildren(...parts.filter(Boolean));
    box.className = question.command || question.path ? "permission" : "";
    box.hidden = false;
    $("composer").hidden = true;
    $("menu").hidden = true;
    if (question.options.length) box.querySelector(".option.on")?.focus();
    else own.focus();
  }

  /* ---------- the input ---------- */

  function submit(text) {
    const command = text.startsWith("/");
    let full = text;
    if (!command && useEditor && editor) {
      full += `\n\n(Open in the editor: ${editor.file}${editor.from ? `, lines ${editor.from}-${editor.to} selected` : ""})`;
    }
    vscode.postMessage({ type: "submit", text: full, images: command ? [] : pictures.map(({ type, data }) => ({ type, data })) });
    if (!command) {
      if (!$("title").textContent) setTitle(text.split("\n")[0].slice(0, 80));
      sent = pictures;
      pictures = [];
      drawPictures();
    }
  }

  function send() {
    const text = input.value.trim();
    if (!text) {
      if (now.running) vscode.postMessage({ type: "stop" });
      return;
    }
    history.push(text);
    back = 0;
    input.value = "";
    grow();
    drawMenu();
    // Clear draft after sending
    if (shownId) {
      try {
        const state = vscode.getState() || {};
        delete state.drafts?.[shownId];
        vscode.setState(state);
      } catch {
        // Ignore errors
      }
    }
    submit(text);
  }

  function grow() {
    input.style.height = "auto";
    input.style.height = `${input.scrollHeight}px`;
    status();
  }

  /** What can follow a command: the engine's own choices when it sends them, else what the panel knows. */
  function argChoices(command) {
    if (Array.isArray(command.choices)) return command.choices.map((c) => (typeof c === "string" ? { text: c } : c)).filter((c) => typeof c?.text === "string");
    if (command.name === "mode") return hello.modes.map((text) => ({ text, hint: text === now.mode ? "current" : "" }));
    if (command.name === "profile") return hello.profiles.map((text) => ({ text }));
    return [];
  }

  /** Where the typing is: a command name, or the words after one. */
  function typing() {
    const name = /^\/([\w-]*)$/.exec(input.value);
    if (name) return { stage: "name", typed: name[1] };
    const arg = /^\/([\w-]+) ([^\n]*)$/.exec(input.value);
    const command = arg && hello.commands.find((c) => c.name === arg[1]);
    if (command) return { stage: "arg", command, typed: arg[2] };
    return undefined;
  }

  /** The rest of what you are typing, faint after the cursor; Tab or → takes it. */
  function ghostText() {
    if (input.selectionStart !== input.value.length || input.selectionEnd !== input.value.length) return "";
    const at = typing();
    if (!at) return "";
    if (at.stage === "name") {
      const command = menu.items[menu.at] ?? hello.commands.find((c) => c.name.startsWith(at.typed));
      if (!command || !command.name.startsWith(at.typed)) return "";
      return command.name.slice(at.typed.length) + (command.needsArgs ? " " : "");
    }
    const choices = argChoices(at.command).filter((c) => c.text.toLowerCase().startsWith(at.typed.toLowerCase()));
    const chosen = menu.entries?.[menu.at]?.text;
    const pick = chosen && chosen.toLowerCase().startsWith(at.typed.toLowerCase()) ? { text: chosen } : choices[0];
    if (pick) return pick.text.slice(at.typed.length);
    // Nothing to pick from: say what goes here, until you start typing it.
    if (!at.typed) return at.command.usage || (at.command.needsArgs ? at.command.hint || "what to do" : "");
    return "";
  }

  /** Usage text is a hint, not something Tab should type. */
  function ghostIsHint() {
    const at = typing();
    return at?.stage === "arg" && !at.typed && !argChoices(at.command).length;
  }

  function drawGhost() {
    const rest = ghostText();
    $("ghost-typed").textContent = rest ? input.value : "";
    $("ghost-rest").textContent = rest;
    $("ghost-rest").className = ghostIsHint() ? "hint" : "";
    $("ghost").hidden = !rest;
  }

  function drawMenu() {
    const at = typing();
    if (at?.stage === "arg") {
      // The words that can follow the command, filtered by what you typed.
      menu.items = [];
      const choices = argChoices(at.command).filter((c) => c.text.toLowerCase().startsWith(at.typed.toLowerCase()) && c.text !== at.typed);
      menu.at = Math.min(menu.at, Math.max(0, choices.length - 1));
      showMenu(choices.map((c) => ({ group: `/${at.command.name}`, label: c.text, text: c.text, hint: c.hint ?? "", run: () => {
        input.value = `/${at.command.name} ${c.text}`;
        closeMenu();
        send();
      } })));
      drawGhost();
      return;
    }
    menu.items = at?.stage === "name" ? hello.commands.filter((c) => c.name.startsWith(at.typed)) : [];
    menu.at = Math.min(menu.at, Math.max(0, menu.items.length - 1));
    showMenu(menu.items.map((c) => ({ group: "Commands", label: `/${c.name}`, hint: c.hint, run: () => take(c) })));
    drawGhost();
  }

  /** One list for every menu: entries may carry a group, a hint and a value on the right. */
  function showMenu(entries, palette = false) {
    menu.entries = entries;
    $("menu-filter").hidden = !palette;
    let group;
    const rows = [];
    entries.forEach((entry, i) => {
      if (entry.group && entry.group !== group) {
        if (group) rows.push(el("div", { class: "rule" }));
        group = entry.group;
        rows.push(el("div", { class: "group" }, group));
      }
      rows.push(el("button", { class: `item${i === menu.at ? " on" : ""}`, role: "option", onclick: entry.run, onmousemove: () => menu.at !== i && ((menu.at = i), mark()) },
        entry.icon ? el("span", { class: "ico" }, icon(ICONS[entry.icon])) : undefined,
        el("span", { class: "label" }, entry.label),
        el("span", { class: "hint" }, entry.hint ?? ""),
        entry.right ? el("span", { class: "right" }, entry.right) : undefined));
    });
    if (palette && !entries.length) rows.push(el("div", { class: "none" }, "No matching commands"));
    $("menu-list").replaceChildren(...rows);
    $("menu").hidden = !palette && !entries.length;
    $("menu").classList.toggle("small", entries.length > 0 && entries.every((e) => e.icon));
    mark();
  }

  function mark() {
    $("menu-list").querySelectorAll(".item").forEach((node, i) => node.classList.toggle("on", i === menu.at));
    $("menu-list").querySelector(".on")?.scrollIntoView({ block: "nearest" });
  }

  function closeMenu() {
    $("menu").hidden = true;
    $("menu-filter").value = "";
    menu.entries = [];
  }

  /** The palette behind the / button: what you can add, do to the session, and choose. */
  function paletteEntries(query) {
    const done = (then) => () => {
      closeMenu();
      then();
      input.focus();
    };
    const all = [
      { group: "Context", label: "Attach file", hint: "A picture from your computer", run: done(() => $("file").click()) },
      { group: "Context", label: "Mention file", hint: editor ? editor.file : "The file open in the editor", run: done(mention) },
      { group: "Session", label: "New conversation", hint: "Start fresh", run: done(newChat) },
      { group: "Session", label: "History", hint: "Reopen an earlier conversation", run: done(() => openHistory()) },
      { group: "Model", label: "Switch model", right: now.lead ?? "", run: () => modelMenu(true) },
      { group: "Model", label: "Mode", right: now.mode, run: () => modeMenu(true) },
      ...hello.commands.map((c) => ({ group: "Commands", label: `/${c.name}`, hint: c.hint, run: () => (closeMenu(), take(c)) })),
    ];
    const q = query.trim().toLowerCase();
    return q ? all.filter((e) => `${e.label} ${e.hint ?? ""}`.toLowerCase().includes(q)) : all;
  }

  function openPalette() {
    if (!$("menu").hidden && !$("menu-filter").hidden) return closeMenu();
    menu = { items: [], entries: [], at: 0 };
    showMenu(paletteEntries(""), true);
    $("menu-filter").focus();
  }

  function mention() {
    if (!editor) return;
    const at = `@${editor.file}${editor.from ? `#${editor.from}-${editor.to}` : ""} `;
    input.value = input.value && !/\s$/.test(input.value) ? `${input.value} ${at}` : input.value + at;
    grow();
  }

  $("menu-filter").addEventListener("input", () => {
    menu.at = 0;
    showMenu(paletteEntries($("menu-filter").value), true);
  });
  $("menu-filter").addEventListener("keydown", (event) => {
    event.stopPropagation();
    const n = menu.entries.length;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (n) menu.at = (menu.at + (event.key === "ArrowDown" ? 1 : n - 1)) % n;
      mark();
    } else if (event.key === "Enter") menu.entries[menu.at]?.run();
    else if (event.key === "Escape") {
      closeMenu();
      input.focus();
    } else return;
    event.preventDefault();
  });

  /** A command from the menu: run it, or leave room for what it needs. */
  function take(command) {
    input.value = `/${command.name}${command.needsArgs ? " " : ""}`;
    $("menu").hidden = true;
    menu.items = [];
    input.focus();
    if (command.needsArgs) {
      menu.at = 0;
      grow();
      drawMenu();
    } else send();
  }

  function modeMenu(fromPalette = false) {
    if (!fromPalette && !$("menu").hidden) return closeMenu();
    menu = { items: [], entries: [], at: hello.modes.indexOf(now.mode) };
    showMenu(hello.modes.map((mode) => ({ group: "Mode", label: mode, right: mode === now.mode ? "current" : "", run: () => setMode(mode) })));
    if (fromPalette) input.focus();
  }

  function setMode(mode) {
    $("menu").hidden = true;
    vscode.postMessage({ type: "mode", mode });
    input.focus();
  }

  function modelMenu(fromPalette = false) {
    if (!fromPalette && !$("menu").hidden) return closeMenu();
    menu = { items: [], entries: [], at: 0 };
    const run = (command) => () => {
      $("menu").hidden = true;
      submit(command);
    };
    showMenu([
      ...hello.profiles.map((name) => ({ group: "Profiles", label: name, hint: "Switch to this profile", run: run(`/profile ${name}`) })),
      { group: "Models", label: "/model", hint: "See who plays which part", run: run("/model") },
    ]);
    if (fromPalette) input.focus();
  }

  function addPictures(files) {
    for (const file of files) {
      if (!/^image\/(png|jpeg|gif|webp)$/.test(file.type) || file.size > 10_000_000 || pictures.length >= 8) continue;
      const reader = new FileReader();
      reader.onload = () => {
        const url = String(reader.result);
        pictures.push({ type: file.type, data: url.slice(url.indexOf(",") + 1), url });
        drawPictures();
      };
      reader.readAsDataURL(file);
    }
  }

  function drawPictures() {
    $("pictures").replaceChildren(
      ...pictures.map((picture, i) =>
        el("span", { class: "attachment" },
          el("img", { src: picture.url, alt: "" }),
          el("span", {}, `Image${pictures.length > 1 ? ` ${i + 1}` : ""}`),
          el("button", { class: "x", title: "Remove", "aria-label": `Remove image ${i + 1}`, onclick: () => (pictures.splice(i, 1), drawPictures()) }, "×"),
        ),
      ),
    );
    $("pictures").hidden = !pictures.length;
  }

  function drawContext() {
    const chip = $("context");
    chip.hidden = !editor;
    if (!editor) return;
    chip.textContent = `${editor.file.split("/").pop()}${editor.from ? `:${editor.from}-${editor.to}` : ""}`;
    chip.className = `chip${useEditor ? "" : " off"}`;
    chip.title = useEditor ? `${editor.file} is mentioned to the agents. Click to leave it out.` : "Click to mention this file.";
  }

  input.addEventListener("input", () => {
    menu.at = 0;
    grow();
    drawMenu();
    saveDraft(shownId, input.value);
  });
  input.addEventListener("paste", (event) => {
    const files = [...(event.clipboardData?.files ?? [])];
    if (files.length) {
      event.preventDefault();
      addPictures(files);
    }
  });
  document.addEventListener("mousedown", (event) => {
    if (!$("menu").hidden && !$("menu").contains(event.target) && !event.target.closest("#slash, #mode, #model, #attach")) closeMenu();
  });
  window.addEventListener("dragover", (event) => event.preventDefault());
  window.addEventListener("drop", (event) => {
    event.preventDefault();
    addPictures(event.dataTransfer?.files ?? []);
  });

  window.addEventListener("keydown", (event) => {
    if (!$("sheet").hidden) {
      if (event.key === "Escape") {
        event.preventDefault();
        sheetBack ? sheetBack() : closeSheet();
      }
      return;
    }
    if (question) {
      const count = question.options.length;
      if (event.key === "Escape") answer(undefined);
      else if (count && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
        question.at = (question.at + (event.key === "ArrowDown" ? 1 : count - 1)) % count;
        drawQuestion();
      } else if (Number(event.key) >= 1 && Number(event.key) <= count) pick(Number(event.key) - 1);
      else if (count && event.key === "Enter") confirm();
      else if (count && event.key === " " && question.multi) pick(question.at);
      else return;
      event.preventDefault();
      return;
    }
    if (event.key === "Tab" && event.shiftKey) {
      event.preventDefault();
      return setMode(hello.modes[(hello.modes.indexOf(now.mode) + 1) % hello.modes.length]);
    }
    if (event.key === "Escape") {
      if (!$("menu").hidden) closeMenu();
      else vscode.postMessage({ type: "stop" });
      return;
    }
    if (event.target !== input || event.isComposing) return;
    if ((event.key === "ArrowRight" || (event.key === "Tab" && !event.shiftKey && typing()?.stage === "arg")) && ghostText() && !ghostIsHint()) {
      event.preventDefault();
      input.value += ghostText();
      menu.at = 0;
      grow();
      drawMenu();
      return;
    }
    const open = !$("menu").hidden && menu.entries?.length;
    const typed = open && menu.items.length;
    if (open && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      menu.at = (menu.at + (event.key === "ArrowDown" ? 1 : menu.entries.length - 1)) % menu.entries.length;
      mark();
      drawGhost();
    } else if (typed && (event.key === "Tab" || (event.key === "Enter" && input.value !== `/${menu.items[menu.at].name}`))) {
      take(menu.items[menu.at]);
    } else if (open && !typed && (event.key === "Enter" || event.key === "Tab")) {
      menu.entries[menu.at].run();
    } else if (event.key === "Enter" && !event.shiftKey) {
      send();
    } else if ((event.key === "ArrowUp" && !input.value) || (back && (event.key === "ArrowUp" || event.key === "ArrowDown"))) {
      back = Math.max(0, Math.min(history.length, back + (event.key === "ArrowUp" ? 1 : -1)));
      input.value = back ? history[history.length - back] : "";
      grow();
    } else return;
    event.preventDefault();
  });

  $("send").addEventListener("click", () => send());
  $("mode").addEventListener("click", modeMenu);
  $("model").addEventListener("click", modelMenu);
  $("slash").addEventListener("click", openPalette);
  $("attach").addEventListener("click", () => {
    if (!$("menu").hidden) return closeMenu();
    menu = { items: [], entries: [], at: 0 };
    const done = (then) => () => (closeMenu(), then(), input.focus());
    showMenu([
      { icon: "upload", label: "Attach file", hint: "From your computer", run: done(() => $("file").click()) },
      { icon: "file", label: "Mention file", hint: editor ? editor.file.split("/").pop() : "Open a file first", run: done(mention) },
    ]);
    input.focus();
  });
  $("file").addEventListener("change", (event) => {
    addPictures(event.target.files);
    event.target.value = "";
  });
  $("context").addEventListener("click", () => {
    useEditor = !useEditor;
    drawContext();
  });

  function reset(askForSessions = true) {
    $("log").replaceChildren();
    $("empty").hidden = false;
    setTitle("");
    changes.clear();
    fileDiffs.clear();
    waiting.clear();
    branch = "";
    drawBadge();
    closeSheet();
    if (askForSessions) vscode.postMessage({ type: "sessions" });
    askForSessions ? play.start() : play.hide();
    cards.clear();
    toolRows.clear();
    taskCard = undefined;
    now = { mode: now.mode, lead: now.lead, running: false, agents: [], tasks: [] };
    if (question) closeQuestion();
    shownId = undefined;
    status();
  }
  function newChat() {
    reset();
    vscode.postMessage({ type: "restart" });
  }
  $("new").addEventListener("click", newChat);


  /* ---------- critters at play on the top edge of the message box ----------
     They live in their own strip above the box, so they never cover text, and the
     strip takes no clicks. They play while a conversation is new, sit down while you
     type, run off once it starts, stop while the panel is hidden, and stand still
     when you prefer less motion. */

  const play = (() => {
    const SCALE = 2;
    const stage = $("stage");
    const calm = matchMedia("(prefers-reduced-motion: reduce)");
    let enabled = true;
    let crew = [];
    let frame = 0;
    let last = 0;
    let settledUntil = 0;
    let leaving = false;
    let stars = [];
    const rand = (a, b) => a + Math.random() * (b - a);
    const pick = (list) => list[Math.floor(Math.random() * list.length)];

    function cast() {
      const others = [...CRITTERS.cast.map((c) => ({ art: c[1], rgb: c[2] })), ...CRITTERS.spares.map((art) => ({ art, rgb: [242, 184, 198] }))].filter((c) => CRITTERS.art[c.art]);
      const chosen = [];
      while (chosen.length < 3 + (Math.random() < 0.5 ? 1 : 0) && others.length) chosen.push(others.splice(Math.floor(Math.random() * others.length), 1)[0]);
      return [{ art: "kanmuru", hero: true }, ...chosen];
    }

    function make(who, i, width) {
      const right = sprite(who.art, SCALE, who.hero ? undefined : who.rgb);
      const left = sprite(who.art, SCALE, who.hero ? undefined : who.rgb, true);
      const perked = who.hero && CRITTERS.art["kanmuru-perked"] ? sprite("kanmuru-perked", SCALE) : undefined;
      const node = el("span", { class: "critter-actor" }, right);
      stage.append(node);
      const w = right.width;
      return { ...who, node, right, left, perked, w, h: right.height, x: (width / (crew.length + 2)) * (i + 1) + rand(-20, 20), y: 0, vx: 0, vy: 0, face: Math.random() < 0.5 ? 1 : -1, mode: "idle", until: performance.now() + rand(200, 1400), target: undefined, step: 0 };
    }

    function start() {
      stop();
      stage.replaceChildren();
      crew = [];
      stars = [];
      leaving = false;
      if (!enabled || !CRITTERS.art.kanmuru) return hide();
      stage.hidden = false;
      document.body.classList.add("critters-on");
      const width = stage.clientWidth || 300;
      for (const who of cast()) crew.push(make(who, crew.length, width));
      // Fewer critters on a narrow panel, so they still have room to run.
      while (crew.length > 2 && crew.reduce((sum, c) => sum + c.w, 0) > width * 0.45) crew.pop().node.remove();
      for (const c of crew) c.x = Math.min(Math.max(0, c.x), width - c.w);
      draw();
      if (!calm.matches) resume();
    }

    function hide() {
      stop();
      stage.hidden = true;
      stage.replaceChildren();
      crew = [];
      document.body.classList.remove("critters-on");
    }

    function resume() {
      if (frame || !crew.length || calm.matches || document.hidden) return;
      last = performance.now();
      frame = requestAnimationFrame(tick);
    }
    function stop() {
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
    }

    function choose(c, t, width) {
      const settled = t < settledUntil;
      if (settled) {
        c.mode = "sit";
        c.vx = 0;
        c.until = t + 400;
        return;
      }
      const roll = Math.random();
      const others = crew.filter((o) => o !== c && o.mode !== "dizzy");
      if (roll < 0.28 && others.length) {
        c.mode = "chase";
        c.target = pick(others);
        c.until = t + rand(1500, 3200);
      } else if (roll < 0.62) {
        c.mode = "run";
        c.goal = rand(0, width - c.w);
        c.until = t + rand(1200, 3000);
      } else if (roll < 0.78) {
        c.mode = "idle";
        c.vx = 0;
        if (c.y === 0) c.vy = rand(110, 150); // a happy hop
        c.until = t + rand(500, 1200);
      } else {
        c.mode = "idle";
        c.vx = 0;
        c.until = t + rand(800, 2200);
      }
    }

    function bonk(a, b, t) {
      const dir = Math.sign(b.x - a.x) || 1;
      b.mode = "dizzy";
      b.vx = dir * 70;
      b.vy = 120;
      b.until = t + 1100;
      a.mode = "idle";
      a.vx = -dir * 40;
      a.vy = 70;
      a.until = t + 600;
      stars.push({ x: (a.x + a.w / 2 + b.x + b.w / 2) / 2, born: t });
    }

    function tick(t) {
      frame = 0;
      const dt = Math.min(0.05, (t - last) / 1000);
      last = t;
      const width = stage.clientWidth || 300;
      for (const c of crew) {
        if (leaving) {
          c.vx = c.face * 150;
        } else if (t > c.until) choose(c, t, width);
        else if (c.mode === "run") {
          const d = c.goal - c.x;
          c.vx = Math.abs(d) < 3 ? 0 : Math.sign(d) * 60;
          if (Math.abs(d) < 3) c.until = t;
        } else if (c.mode === "chase" && c.target) {
          const d = c.target.x - c.x;
          c.vx = Math.sign(d) * 95;
          if (Math.random() < 0.01 && c.y === 0) c.vy = 130;
          if (Math.abs(d) < (c.w + c.target.w) / 2 - 4 && Math.abs(c.y - c.target.y) < 12 && c.target.mode !== "dizzy") bonk(c, c.target, t);
        } else if (c.mode !== "dizzy") c.vx *= 0.85;
        if (c.mode === "dizzy") c.vx *= 0.92;
        c.x += c.vx * dt;
        if (c.vy || c.y > 0) {
          c.y += c.vy * dt;
          c.vy -= 520 * dt;
          if (c.y <= 0) (c.y = 0), (c.vy = 0);
        }
        if (!leaving) {
          if (c.x < 0) (c.x = 0), (c.vx = Math.abs(c.vx));
          if (c.x > width - c.w) (c.x = width - c.w), (c.vx = -Math.abs(c.vx));
        }
        if (Math.abs(c.vx) > 5) c.face = Math.sign(c.vx);
        c.step += Math.abs(c.vx) * dt;
      }
      stars = stars.filter((s) => t - s.born < 700);
      draw(t);
      if (leaving && crew.every((c) => c.x > width + 4 || c.x < -c.w - 4)) return hide();
      resume();
    }

    function draw(t = performance.now()) {
      const width = stage.clientWidth || 300;
      for (const c of crew) {
        // The panel may have narrowed since they last moved.
        if (!leaving) c.x = Math.max(0, Math.min(c.x, width - c.w));
        const hop = c.y === 0 && Math.abs(c.vx) > 5 && Math.floor(c.step / 6) % 2 ? 1 : 0; // the one-pixel run bob, as in the terminal
        const look = c.perked && (c.mode === "chase" || c.mode === "sit") ? c.perked : c.face < 0 ? c.left : c.right;
        if (c.node.firstChild !== look) c.node.replaceChildren(look);
        c.node.style.transform = `translate(${Math.round(c.x)}px, ${-Math.round(c.y) - hop * SCALE}px)${c.mode === "dizzy" ? ` rotate(${Math.sin(t / 60) * 8}deg)` : ""}`;
      }
      stage.querySelectorAll(".bonk").forEach((n) => n.remove());
      for (const s of stars) {
        const age = (t - s.born) / 700;
        stage.append(el("span", { class: "bonk", style: `transform: translate(${Math.round(s.x - 5)}px, ${-12 - Math.round(age * 10)}px); opacity: ${1 - age}` }, "✦"));
      }
    }

    return {
      start,
      hide,
      /** You are typing: they sit and watch. */
      settle() {
        if (!crew.length) return;
        settledUntil = performance.now() + 2500;
        for (const c of crew) c.until = 0;
      },
      /** The conversation began: they run off the edge. */
      leave() {
        if (!crew.length) return;
        if (calm.matches) return hide();
        leaving = true;
        const width = stage.clientWidth || 300;
        for (const c of crew) c.face = c.x + c.w / 2 > width / 2 ? 1 : -1;
        resume();
      },
      set(on) {
        enabled = on;
        if (!on) hide();
        else if (!crew.length && !$("log").childElementCount) start();
      },
      visible() {
        document.hidden ? stop() : resume();
      },
      motion() {
        calm.matches ? (stop(), draw()) : resume();
      },
    };
  })();
  document.addEventListener("visibilitychange", () => play.visible());
  new ResizeObserver(() => play.motion()).observe($("stage"));
  matchMedia("(prefers-reduced-motion: reduce)").addEventListener("change", () => play.motion());
  input.addEventListener("input", () => play.settle());
  input.addEventListener("keyup", (event) => /^Arrow|Home|End/.test(event.key) && drawGhost());
  input.addEventListener("blur", () => ($("ghost").hidden = true));
  input.addEventListener("focus", drawGhost);

  /* ---------- sheets: one modal for changes, history and the agent map ---------- */

  let sheetBack;
  function openSheet(title, body, back) {
    $("sheet-title").textContent = title;
    $("sheet-body").replaceChildren(...body);
    sheetBack = back;
    $("sheet-back").hidden = !back;
    $("sheet").hidden = false;
    ($("sheet-body").querySelector("input, button") ?? $("sheet-close")).focus();
  }
  function closeSheet() {
    if ($("sheet").hidden) return false;
    $("sheet").hidden = true;
    input.focus();
    return true;
  }
  $("sheet-close").addEventListener("click", closeSheet);
  $("sheet-back").addEventListener("click", () => sheetBack?.());
  $("sheet").querySelector(".backdrop").addEventListener("click", closeSheet);

  /* ---------- changes: what this conversation did to files ---------- */

  const changes = new Map(); // file -> { added, removed, run }
  let branch = "";

  function noteChange(file, added, removed, run) {
    const was = changes.get(file) ?? { added: 0, removed: 0 };
    changes.set(file, { added: was.added + added, removed: was.removed + removed, run: run ?? was.run });
    drawBadge();
  }

  function drawBadge() {
    let added = 0, removed = 0;
    for (const c of changes.values()) (added += c.added), (removed += c.removed);
    const badge = $("changes");
    badge.hidden = !changes.size;
    const parts = added || removed ? [el("span", { class: "plus" }, `+${added}`), removed ? el("span", { class: "minus" }, `−${removed}`) : undefined] : [el("span", {}, `${changes.size} file${changes.size === 1 ? "" : "s"}`)];
    badge.replaceChildren(...parts.filter(Boolean));
    badge.title = `${changes.size} file${changes.size === 1 ? "" : "s"} changed`;
    badge.setAttribute("aria-label", `${changes.size} files changed, ${added} lines added, ${removed} removed. Show changes`);
  }

  function showChanges() {
    mapOpen = undefined;
    const files = [...changes.entries()];
    openSheet("Changes", [
      el("div", { class: "sheet-meta" }, el("span", { class: "ico" }, icon(ICONS.branch)), branch || (now.mode === "solo" ? "Your folder" : "Working copy"), el("span", { class: "faint" }, ` · ${files.length} file${files.length === 1 ? "" : "s"}`)),
      el("div", { class: "files sheet-files" }, ...files.map(([file, c]) => fileRow(file, c.run))),
    ]);
  }
  $("changes").addEventListener("click", showChanges);

  function setTitle(text) {
    $("title").textContent = text;
    vscode.postMessage({ type: "title", title: text || "Kanmuru" });
  }

  /* ---------- agent map: who is working, with their critter ---------- */

  let mapOpen; // undefined, "map", or an agent key
  const ROLE = { work: "Worker", plan: "Lead", side: "Helper", check: "Critic" };
  const agentKey = (a) => `${a.key} ${a.since}`;
  const agentName = (a) => (a.role === "work" ? `Worker ${a.key}` : a.role === "side" ? `Helper ${a.key}` : ROLE[a.role] ?? "Critic");

  function agentRow(a) {
    const meta = [ROLE[a.role] ?? "Agent", a.model, a.tokens ? `${count(a.tokens)} tokens` : ""].filter(Boolean).join(" · ");
    return el("button", { class: `sheet-row agent-row ${a.running ? "running" : a.ok ? "ok" : "bad"}`, onclick: () => showAgent(agentKey(a)) },
      el("span", { class: "critter" }, critterFor(a.model, 2)),
      el("span", { class: "main col" }, el("span", { class: "name" }, a.title || agentName(a)), el("span", { class: "meta" }, meta)),
      el("span", { class: "when" }, a.since ? clock((a.running ? Date.now() : a.ended ?? Date.now()) - a.since) : ""),
      el("span", { class: "ico chev" }, icon("M6 3.5 10.5 8 6 12.5")));
  }

  function showAgentMap() {
    mapOpen = "map";
    const lead = now.agents.find((a) => a.role === "plan");
    const rest = now.agents.filter((a) => a !== lead);
    const head = el("div", { class: "sheet-row agent-row lead" },
      el("span", { class: "critter" }, sprite("kanmuru", 2)),
      el("span", { class: "main col" }, el("span", { class: "name" }, $("title").textContent || "This conversation"), el("span", { class: "meta" }, ["Lead", now.lead, now.tokens ? `${count(now.tokens)} tokens` : ""].filter(Boolean).join(" · "))));
    const running = rest.filter((a) => a.running).length;
    openSheet("Agent map", [
      lead ? agentRow(lead) : head,
      el("div", { class: "rule" }),
      el("div", { class: "group" }, rest.length ? `${rest.length} agent${rest.length === 1 ? "" : "s"}${running ? ` · ${running} working` : ""}` : "No other agents yet"),
      ...rest.map(agentRow),
    ]);
  }

  function showAgent(key) {
    const a = now.agents.find((x) => agentKey(x) === key);
    if (!a) return showAgentMap();
    mapOpen = key;
    const state = a.running ? "Running" : a.ok ? "Done" : "Failed";
    const body = [
      el("div", { class: "agent-status" }, el("span", { class: "critter" }, critterFor(a.model, 3)), el("span", {}, el("b", { class: `state ${a.running ? "running" : a.ok ? "ok" : "bad"}` }, state), ` · ${agentName(a)} · ${a.model}${a.since ? ` · ${clock((a.running ? Date.now() : a.ended ?? Date.now()) - a.since)}` : ""}`)),
      a.doing ? el("pre", { class: "command" }, a.doing) : undefined,
      el("div", { class: "group" }, "Output"),
      el("pre", { class: "agent-log" }, a.lines?.length ? a.lines.join("\n") : "No output yet"),
      a.running ? el("button", { class: "secondary", onclick: () => vscode.postMessage({ type: "stop" }) }, "Stop") : undefined,
    ];
    openSheet(a.title || agentName(a), body.filter(Boolean), showAgentMap);
    const log = $("sheet-body").querySelector(".agent-log");
    log.scrollTop = log.scrollHeight;
  }

  function redrawMap() {
    $("agents").hidden = !now.agents.length;
    if (!mapOpen || $("sheet").hidden) return (mapOpen = undefined);
    const keep = $("sheet-body").scrollTop;
    mapOpen === "map" ? showAgentMap() : showAgent(mapOpen);
    $("sheet-body").scrollTop = keep;
  }
  $("agents").addEventListener("click", showAgentMap);
  $("spinner").addEventListener("click", () => now.agents.length && showAgentMap());

  /* ---------- settings: everything you could type, as things to click ---------- */

  let critters = true;

  function showSettings() {
    mapOpen = undefined;
    const section = (name) => el("div", { class: "group" }, name);
    const run = (text) => () => (closeSheet(), submit(text));
    const modes = el("div", { class: "segmented", role: "radiogroup", "aria-label": "Mode" },
      ...hello.modes.map((mode) => el("button", { class: mode === now.mode ? "on" : "", role: "radio", "aria-checked": String(mode === now.mode), onclick: () => (setMode(mode), showSettings()) }, mode)));
    const toggle = el("button", { class: `switch${critters ? " on" : ""}`, role: "switch", "aria-checked": String(critters), "aria-label": "Critters", onclick: () => {
      critters = !critters;
      vscode.postMessage({ type: "setting", key: "critters", value: critters });
      play.set(critters);
      showSettings();
    } }, el("span", { class: "knob" }));
    const commands = hello.commands.filter((c) => !["profile", "mode"].includes(c.name));
    openSheet("Settings", [
      section("Mode"),
      el("div", { class: "setting" }, modes),
      el("div", { class: "setting-note" }, "Shift+Tab in the message box cycles through these."),
      section("Models"),
      el("button", { class: "sheet-row", onclick: run("/model") }, el("span", { class: "main col" }, el("span", { class: "name" }, "Who plays which part"), el("span", { class: "meta" }, now.lead ? `Lead: ${now.lead}` : "See the lead, workers and critic")), el("span", { class: "ico chev" }, icon("M6 3.5 10.5 8 6 12.5"))),
      ...hello.profiles.map((name) => el("button", { class: "sheet-row", onclick: run(`/profile ${name}`) }, el("span", { class: "main col" }, el("span", { class: "name" }, name), el("span", { class: "meta" }, "Switch to this profile")), el("span", { class: "ico chev" }, icon("M6 3.5 10.5 8 6 12.5")))),
      section("Panel"),
      el("div", { class: "sheet-row static" }, el("span", { class: "main col" }, el("span", { class: "name" }, "Critters"), el("span", { class: "meta" }, "Pixel critters play on the message box in a new conversation")), toggle),
      el("button", { class: "sheet-row", onclick: () => vscode.postMessage({ type: "openSettings" }) }, el("span", { class: "main col" }, el("span", { class: "name" }, "All Kanmuru settings"), el("span", { class: "meta" }, "Paths, Node, environment variables")), el("span", { class: "ico chev" }, icon("M6 3.5 10.5 8 6 12.5"))),
      commands.length ? section("Commands") : undefined,
      ...commands.map((c) => el("button", { class: "sheet-row", onclick: () => {
        closeSheet();
        if (c.needsArgs) take(c);
        else submit(`/${c.name}`);
      } }, el("span", { class: "main col" }, el("span", { class: "name mono" }, `/${c.name}`), el("span", { class: "meta" }, c.hint ?? "")), el("span", { class: "faint small" }, c.needsArgs ? "needs input" : ""))),
    ].filter(Boolean));
  }
  $("settings").addEventListener("click", showSettings);

  /* ---------- sessions ---------- */

  let sessions = [];

  function ago(when) {
    const t = typeof when === "number" ? when : Date.parse(when);
    if (!Number.isFinite(t)) return "";
    const s = Math.max(0, (Date.now() - t) / 1000);
    if (s < 45) return "now";
    if (s < 3600) return `${Math.round(s / 60)}m`;
    if (s < 86400) return `${Math.round(s / 3600)}h`;
    if (s < 86400 * 30) return `${Math.round(s / 86400)}d`;
    return new Date(t).toLocaleDateString();
  }

  function openSession(id) {
    closeSheet();
    vscode.postMessage({ type: "session-open", id });
  }

  /* History: every earlier conversation, searchable, each one can be renamed or deleted. */
  let historyOpen = false;
  let historyQuery = "";
  let editing; // id being renamed
  let deleting; // id waiting for a second click

  const HISTORY_ICONS = {
    pencil: "M10.5 2.5l3 3-8 8h-3v-3zM9 4l3 3",
    trash: "M3 4.5h10M6.5 4.5v-2h3v2M4.5 4.5l.7 9h5.6l.7-9",
  };

  function openHistory() {
    mapOpen = undefined;
    historyOpen = true;
    historyQuery = "";
    editing = deleting = undefined;
    vscode.postMessage({ type: "sessions" });
    const search = el("input", { id: "history-search", class: "search", placeholder: "Search conversations", "aria-label": "Search conversations" });
    search.addEventListener("input", () => ((historyQuery = search.value), drawHistory()));
    search.addEventListener("keydown", (event) => {
      if (event.key === "ArrowDown") $("history-list").querySelector(".sheet-row")?.focus(), event.preventDefault();
    });
    openSheet("History", [search, el("div", { id: "history-list" })]);
    drawHistory();
    search.focus();
  }

  function drawHistory() {
    if (!historyOpen || $("sheet").hidden || !$("history-list")) return;
    const q = historyQuery.trim().toLowerCase();
    const found = sessions.filter((item) => !q || (item.title ?? "").toLowerCase().includes(q));
    const day = 86400000;
    const start = new Date().setHours(0, 0, 0, 0);
    const when = (item) => (typeof item.updated === "number" ? item.updated : Date.parse(item.updated)) || 0;
    const groups = [["Today", (t) => t >= start], ["Last 7 days", (t) => t >= start - 6 * day && t < start], ["Older", (t) => t < start - 6 * day]];
    const rows = [];
    for (const [name, test] of groups) {
      const items = found.filter((item) => test(when(item)));
      if (!items.length) continue;
      rows.push(el("div", { class: "group" }, name));
      for (const item of items) rows.push(historyRow(item));
    }
    if (!rows.length) rows.push(el("div", { class: "none" }, sessions.length ? "No conversation matches." : "No earlier conversations yet."));
    $("history-list").replaceChildren(...rows);
    $("history-list").querySelector(".rename")?.focus();
  }

  function historyRow(item) {
    if (editing === item.id) {
      const box = el("input", { class: "rename", value: item.title ?? "", "aria-label": "New name" });
      const save = () => {
        const title = box.value.trim();
        editing = undefined;
        if (title && title !== item.title) {
          item.title = title;
          vscode.postMessage({ type: "session-rename", id: item.id, title });
        }
        drawHistory();
      };
      box.addEventListener("keydown", (event) => {
        event.stopPropagation();
        if (event.key === "Enter") save();
        if (event.key === "Escape") (editing = undefined), drawHistory();
      });
      box.addEventListener("blur", save);
      return el("div", { class: "sheet-row editing" }, box);
    }
    if (deleting === item.id) {
      return el("div", { class: "sheet-row confirm" },
        el("span", { class: "main" }, el("span", { class: "name" }, `Delete “${item.title || "Untitled"}”?`)),
        el("button", { class: "danger", onclick: () => {
          sessions = sessions.filter((s) => s.id !== item.id);
          deleting = undefined;
          vscode.postMessage({ type: "session-delete", id: item.id });
          drawHistory();
          drawRecent();
        } }, "Delete"),
        el("button", { class: "ghost", onclick: () => ((deleting = undefined), drawHistory()) }, "Cancel"));
    }
    const actions = el("span", { class: "actions" },
      el("button", { class: "icon", title: "Rename", "aria-label": `Rename ${item.title}`, onclick: (event) => (event.stopPropagation(), (editing = item.id), drawHistory()) }, icon(HISTORY_ICONS.pencil)),
      el("button", { class: "icon", title: "Delete", "aria-label": `Delete ${item.title}`, onclick: (event) => (event.stopPropagation(), (deleting = item.id), drawHistory()) }, icon(HISTORY_ICONS.trash)));
    const row = el("div", { class: "sheet-row session-row", tabindex: "0", role: "button", onclick: () => openSession(item.id) },
      el("span", { class: "main" }, el("span", { class: "name" }, item.title || "Untitled")),
      item.mode ? el("span", { class: "tag" }, item.mode) : undefined,
      el("span", { class: "when" }, ago(item.updated)),
      actions);
    row.addEventListener("keydown", (event) => {
      if (event.target !== row) return;
      if (event.key === "Enter") openSession(item.id);
      else if (event.key === "F2") (editing = item.id), drawHistory();
      else if (event.key === "Delete") (deleting = item.id), drawHistory();
      else if (event.key === "ArrowDown") row.nextElementSibling?.closest(".session-row") ? row.nextElementSibling.focus() : row.parentElement.querySelectorAll(".session-row")[[...row.parentElement.querySelectorAll(".session-row")].indexOf(row) + 1]?.focus();
      else if (event.key === "ArrowUp") {
        const all = [...row.parentElement.querySelectorAll(".session-row")];
        (all[all.indexOf(row) - 1] ?? $("history-search")).focus();
      } else return;
      event.preventDefault();
    });
    return row;
  }
  $("history").addEventListener("click", openHistory);

  function drawRecent() {
    const list = sessions.slice(0, 5);
    $("recent").hidden = !list.length;
    $("tip").hidden = Boolean(list.length);
    $("recent-list").replaceChildren(...list.map((item) => el("button", { class: "session", onclick: () => openSession(item.id), title: item.title }, el("span", { class: "name" }, item.title || "Untitled"), el("span", { class: "when" }, ago(item.updated)))));
  }

  /* ---------- messages ---------- */

  window.addEventListener("message", ({ data }) => handle(data));

  function handle(message) {
    switch (message.type) {
      case "hello":
        hello = message;
        break;
      case "now": {
        const started = message.running && !now.running;
        now = message;
        if (started) {
          verb = VERBS[Math.floor(Math.random() * VERBS.length)];
          taskCard = undefined;
        }
        agents();
        tasks();
        status();
        redrawMap();
        break;
      }
      case "said": {
        play.leave();
        const text = message.text.replace(/\n\n\(Open in the editor: [^)]*\)$/, "");
        if (!$("title").textContent) setTitle(text.split("\n")[0].slice(0, 80));
        const node = el("div", { class: "user" }, text);
        for (const picture of sent) node.append(el("img", { src: picture.url, alt: "attached picture" }));
        sent = [];
        add(node);
        break;
      }
      case "answer":
        row("answer", markdown(message.text));
        break;
      case "output":
        row("note", el("pre", {}, message.text));
        break;
      case "note":
        row(TONES[message.kind] ?? "note", message.text);
        break;
      case "problem":
        row("bad", message.text);
        break;
      case "log":
        row(logTone(message.text), sentence(message.text));
        break;
      case "summary":
        if (message.branch) branch = message.branch;
        for (const file of message.files ?? []) if (!changes.has(file)) noteChange(file, 0, 0, message.run);
        summary(message);
        break;
      case "changed":
        for (const file of message.files) if (!changes.has(file)) noteChange(file, 0, 0);
        add(el("div", { class: "card" }, el("h4", {}, `${message.files.length} file${message.files.length === 1 ? "" : "s"} changed`), el("div", { class: "files" }, ...message.files.map((file) => fileRow(file)))));
        break;
      case "diff-text": {
        const show = waiting.get(`${message.run ?? ""}|${message.file}`);
        waiting.delete(`${message.run ?? ""}|${message.file}`);
        show?.(typeof message.diff === "string" ? message.diff : "", typeof message.note === "string" ? message.note : "");
        break;
      }
      case "sessions":
        sessions = Array.isArray(message.items) ? message.items : [];
        drawRecent();
        drawHistory();
        break;
      case "transcript": {
        // An earlier conversation: start clean, then replay it as if it were live.
        reset(false);
        shownId = message.id;
        const found = sessions.find((item) => item.id === message.id);
        if (found?.title) setTitle(found.title);
        for (const item of Array.isArray(message.items) ? message.items : []) if (item && item.type !== "transcript") handle(item);
        // Load draft if input box is empty
        if (!input.value) {
          const draft = loadDraft(shownId);
          if (draft !== undefined) input.value = draft;
        }
        break;
      }
      case "tool":
        tool(message);
        break;
      case "ask":
        ask(message);
        break;
      case "asked":
        if (question?.id === message.id) closeQuestion();
        break;
      case "editor":
        editor = message;
        drawContext();
        break;
      case "clear":
      case "reset":
        reset();
        break;
      case "gone":
        if (question) closeQuestion();
        now = { ...now, running: false, agents: [] };
        status();
        row("bad", el("pre", {}, message.text), el("button", { class: "primary", onclick: () => (reset(), vscode.postMessage({ type: "restart" })) }, "Start again"));
        break;
      case "settings":
        if (typeof message.folder === "string") root = message.folder;
        critters = message.critters !== false;
        play.set(critters);
        break;
      case "focus":
        input.focus();
        break;
    }
  }

  status();
  input.focus();
  // VS Code keeps a tab across a reload only if its page has saved some state.
  vscode.setState({ kanmuru: 1 });
  requestAnimationFrame(() => play.start());
  vscode.postMessage({ type: "ready" });
  vscode.postMessage({ type: "sessions" });
})();
