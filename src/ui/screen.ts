/**
 * Output scrolls above; a status area and the boxed input stay pinned below it.
 * The footer is erased and drawn again, so the terminal keeps normal scrollback.
 */
import { emitKeypressEvents, type Key } from "node:readline";
import type { Question } from "../interview.ts";
import { charWidth, clean, fit, pad, printable, width, wrap, type Paint } from "./style.ts";

const ESC = String.fromCharCode(27);

export interface Command {
  name: string;
  hint: string;
  /** Picking it from the menu fills it in instead of running it. */
  needsArgs?: boolean;
  /** What can come next, given the words already typed after the name. */
  args?: (before: string[]) => Arguments;
  /** Everything after the name is one piece of free text, such as a shell command. */
  wholeLine?: boolean;
  /** A shortcut: it works, but the menu keeps it back. */
  minor?: boolean;
  /** Listed only while there is something for it to do. */
  when?: () => boolean;
}

export interface Choice {
  text: string;
  hint?: string;
}

export interface Arguments {
  choices: Choice[];
  /** A grey reminder of what goes here. It cannot be accepted. */
  usage?: string;
}

/** One row of the menu under the input. */
interface Item {
  label: string;
  hint: string;
  /** The whole line once accepted. */
  line: string;
  command?: Command;
}

interface Menu {
  items: Item[];
  usage: string;
  /** Enter should take the highlighted row instead of sending the line. */
  enterAccepts: boolean;
}

export interface View {
  /** Lines that stay at the top of the window while the input stays at the bottom. */
  banner?: string[];
  /** Lines above the input, already painted and cut to the width. */
  status: string[];
  placeholder: string;
  /** Kanmuru is asking something: the box turns amber. */
  asking: boolean;
  hint: string;
  right: string;
  /** Shown in an empty box; Tab takes it. */
  suggestion?: string;
}

export interface ScreenOptions {
  input: NodeJS.ReadableStream & { setRawMode?: (on: boolean) => unknown };
  output: NodeJS.WritableStream & { columns?: number; rows?: number };
  paint: Paint;
  commands: Command[];
  view: (width: number) => View;
  submit: (text: string) => void;
  /** A key was pressed. */
  touched?: () => void;
  /** Stops the running work. False when nothing is running. */
  interrupt: () => boolean;
  /** Shift+Tab. */
  cycle?: () => void;
}

/** A question waiting for you, drawn in place of the input. */
interface Asking {
  q: Question;
  at: number;
  chosen: Set<number>;
  /** Writing your own answer. */
  typing: boolean;
  /** What was in the input before the question took it over. */
  draft: string[];
  done: (answer?: string) => void;
}

interface Full {
  draw: (columns: number, rows: number) => string[];
  /** True leaves the full view. */
  key: (name: string, str: string) => boolean;
  timer: NodeJS.Timeout;
}

const OWN = "Type your own answer";

export class Screen {
  readonly closed: Promise<void>;
  private finish!: () => void;
  private options: ScreenOptions;
  private text: string[] = [];
  private at = 0;
  private history: string[] = [];
  private back = 0;
  private draft: string[] = [];
  private picked = 0;
  /** The highlight was moved with the arrows. */
  private arrowed = false;
  private suggestion = "";
  private widths: number[] = [];
  private cursorRow = 0;
  private cursorCol = 0;
  private drawn = false;
  /** The screen row where the footer starts, counted from the top. */
  private top = 0;
  private open = false;
  private pasting = false;
  private lastKey = "";
  private leaving?: NodeJS.Timeout;
  private asking?: Asking;
  private queue: Promise<unknown> = Promise.resolve();
  private full?: Full;
  private held: string[] = [];

  constructor(options: ScreenOptions) {
    this.options = options;
    this.closed = new Promise((resolve) => (this.finish = resolve));
  }

  private get columns(): number {
    return Math.max(32, this.options.output.columns || 80);
  }

  start(): void {
    const { input, output } = this.options;
    this.open = true;
    emitKeypressEvents(input);
    input.setRawMode?.(true);
    input.on("keypress", this.onKey);
    input.on("end", this.close);
    input.resume();
    output.on("resize", this.refresh);
    process.once("exit", this.restore);
    output.write(`${ESC}[?2004h`);
    this.refresh();
  }

  /** Asks with a list to pick from. Undefined means you backed out. */
  ask(q: Question): Promise<string | undefined> {
    const run = () =>
      new Promise<string | undefined>((resolve) => {
        if (!this.open) return resolve(undefined);
        this.leaveFull();
        const draft = this.text;
        this.text = [];
        this.at = 0;
        this.asking = {
          q,
          at: 0,
          chosen: new Set(),
          typing: q.options.length === 0,
          draft,
          done: (answer) => {
            this.asking = undefined;
            this.set(draft.join(""));
            this.edited();
            resolve(answer);
            this.refresh();
          },
        };
        this.refresh();
      });
    // One question at a time, in the order they came.
    const next = this.queue.then(run);
    this.queue = next;
    return next;
  }

  /** Drops the open question, as if you had pressed Esc. */
  dismiss(): void {
    this.asking?.done(undefined);
  }

  /** Shows `draw` over the whole window until `key` says to leave. */
  takeover(draw: Full["draw"], key: Full["key"]): void {
    if (!this.open || this.full) return;
    this.options.output.write(`${this.erase()}${ESC}[?1049h`);
    const timer = setInterval(this.refresh, 150);
    timer.unref();
    this.full = { draw, key, timer };
    this.refresh();
  }

  private leaveFull(): void {
    if (!this.full) return;
    clearInterval(this.full.timer);
    this.full = undefined;
    this.options.output.write(`${ESC}[?1049l`);
    const held = this.held.splice(0);
    if (held.length) this.print(held.join("\n"));
    else this.refresh();
  }

  close = (): void => {
    if (!this.open) return;
    this.leaveFull();
    this.dismiss();
    this.options.output.write(this.erase());
    this.open = false;
    clearTimeout(this.leaving);
    const { input, output } = this.options;
    input.off("keypress", this.onKey);
    input.off("end", this.close);
    output.off("resize", this.refresh);
    process.off("exit", this.restore);
    this.restore();
    input.pause();
    this.finish();
  };

  private restore = (): void => {
    if (this.full) this.options.output.write(`${ESC}[?1049l`);
    this.options.input.setRawMode?.(false);
    this.options.output.write(`${ESC}[?2004l${ESC}[?25h`);
  };

  /** Adds text to the scrolling part. */
  print(block: string): void {
    if (!this.open) return;
    if (this.full) return void this.held.push(block);
    const erase = this.erase();
    const rows = block.split("\n").reduce((sum, line) => sum + Math.max(1, Math.ceil(width(line) / this.columns)), 0);
    this.top = Math.min((this.options.output.rows || 30) - 1, this.top + rows);
    this.write(`${erase}${block}\n${this.frame()}`);
  }

  refresh = (): void => {
    if (!this.open) return;
    if (this.full) {
      const lines = this.full.draw(this.columns, this.options.output.rows || 30);
      return void this.options.output.write(`${ESC}[?2026h${ESC}[?25l${ESC}[H${lines.map((line) => `${line}${ESC}[K`).join("\n")}${ESC}[J${ESC}[?2026l`);
    }
    const erase = this.erase();
    this.write(erase + this.frame());
  };

  /** The question's box: what is asked, the choices, and where the cursor sits. */
  private questionBox(size: number, height: number): { lines: string[]; row: number; col: number; hint: string } {
    const { paint } = this.options;
    const asking = this.asking!;
    const { q } = asking;
    const inner = size - 4;
    const edge = (text: string) => paint("blue", text);
    const line = (text = "") => `${edge("│")} ${pad(text, inner)} ${edge("│")}`;
    const title = q.header ? ` ${fit(clean(q.header), inner - 4)} ` : "";
    const body: string[] = [...wrap(clean(q.question), inner).slice(0, 8).map((text) => paint("amber", text, true))];
    let row = 0;
    let col = 0;
    let hint: string;
    if (asking.typing) {
      const typed = this.text.join("").replace(/\n/g, " ");
      // Keep the end in view when the answer is longer than the box.
      const chars = [...typed];
      const from = Math.max(0, this.at - (inner - 3));
      body.push("", `${paint("blue", "ϟ", true)} ${fit(chars.slice(from).join(""), inner - 2)}`);
      row = body.length - 1;
      col = 4 + width(chars.slice(from, this.at).join(""));
      hint = q.options.length ? "enter sends · esc back to the choices" : "enter sends · esc skips";
    } else {
      const labels = [...q.options, { label: OWN, description: undefined }];
      // Descriptions go first when the window is short.
      const room = height - body.length - labels.length - 8;
      const explain = room >= labels.length;
      body.push("");
      labels.forEach((option, i) => {
        const on = i === asking.at;
        const box = q.multiSelect && i < q.options.length ? (asking.chosen.has(i) ? "[x] " : "[ ] ") : "";
        const text = fit(`${i + 1}. ${box}${clean(option.label)}`, inner - 2);
        if (on) row = body.length;
        body.push(`${on ? paint("amber", "▸ ", true) : "  "}${paint(on ? "blue" : "gray", text, on)}`);
        if (explain && option.description) body.push(paint("gray", `     ${fit(clean(option.description), inner - 5)}`));
      });
      col = 4;
      hint = q.multiSelect ? "↑↓ move · space ticks · enter confirms · esc skips" : "↑↓ or a number · enter picks · esc skips";
    }
    const top = `${edge("╭─")}${paint("blue", title, true)}${edge(`${"─".repeat(Math.max(0, size - 3 - width(title)))}╮`)}`;
    return { lines: [top, ...body.map(line), edge(`╰${"─".repeat(size - 2)}╯`)], row: row + 1, col, hint };
  }

  private questionFrame(): string {
    const { paint, output } = this.options;
    const size = this.columns - 1;
    const height = output.rows || 30;
    const view = this.options.view(size);
    const box = this.questionBox(size, height);
    const status = view.status.slice(0, Math.max(0, height - box.lines.length - 4));
    const content = ["", ...status, ...(status.length ? [""] : []), ...box.lines, `  ${paint("gray", fit(box.hint, size - 2))}`];
    const gap = output.rows ? Math.max(0, height - this.top - content.length) : 0;
    if (output.rows) this.top = Math.max(0, Math.min(this.top, height - content.length));
    const lines = [...Array<string>(gap).fill(""), ...content];
    this.widths = lines.map(width);
    this.cursorRow = gap + 1 + status.length + (status.length ? 1 : 0) + box.row;
    this.cursorCol = box.col;
    this.drawn = true;
    const up = lines.length - 1 - this.cursorRow;
    return `${lines.join("\n")}${up ? `${ESC}[${up}A` : ""}\r${ESC}[${this.cursorCol}C`;
  }

  /** True when the key belonged to the question. */
  private answerKey(name: string, str: string | undefined, ctrl: boolean): boolean {
    const asking = this.asking!;
    const { q } = asking;
    const enter = name === "return" || name === "enter";
    if (ctrl && name === "c") asking.done(undefined);
    else if (name === "escape") {
      if (asking.typing && q.options.length) {
        asking.typing = false;
        this.set("");
      } else asking.done(undefined);
    } else if (asking.typing) {
      if (!enter) return false;
      const answer = this.text.join("").trim();
      if (answer) asking.done(answer);
    } else {
      const count = q.options.length + 1;
      const digit = str && /^[1-9]$/.test(str) ? Number(str) - 1 : -1;
      if (name === "up") asking.at = (asking.at + count - 1) % count;
      else if (name === "down") asking.at = (asking.at + 1) % count;
      else if (digit >= 0 && digit < count) {
        asking.at = digit;
        if (digit === count - 1) asking.typing = true;
        else if (q.multiSelect) asking.chosen.has(digit) ? asking.chosen.delete(digit) : asking.chosen.add(digit);
        else asking.done(q.options[digit].label);
      } else if (name === "space" && q.multiSelect && asking.at < q.options.length) {
        asking.chosen.has(asking.at) ? asking.chosen.delete(asking.at) : asking.chosen.add(asking.at);
      } else if (enter) {
        if (asking.at === count - 1) asking.typing = true;
        else if (q.multiSelect) {
          const picked = asking.chosen.size ? [...asking.chosen].sort((a, b) => a - b) : [asking.at];
          asking.done(picked.map((i) => q.options[i].label).join(", "));
        } else asking.done(q.options[asking.at].label);
      }
    }
    this.refresh();
    return true;
  }

  /** The footer goes first: terminals keep cleared text in scrollback. */
  wipe(): void {
    this.options.output.write(`${this.erase()}${ESC}[2J${ESC}[H`);
    this.top = 0;
  }

  /** One write per frame, so nothing flickers. */
  private write(body: string): void {
    this.options.output.write(`${ESC}[?2026h${ESC}[?25l${body}${ESC}[?25h${ESC}[?2026l`);
  }

  private erase(): string {
    if (!this.drawn) return "";
    this.drawn = false;
    // A narrower window wraps the old lines, so count the rows they take now.
    const columns = this.columns;
    let up = Math.floor(this.cursorCol / columns);
    for (let i = 0; i < this.cursorRow; i++) up += Math.max(1, Math.ceil(this.widths[i] / columns));
    return `\r${up ? `${ESC}[${up}A` : ""}${ESC}[J`;
  }

  private menu(): Menu {
    const none: Menu = { items: [], usage: "", enterAccepts: false };
    // A recalled line keeps the arrows for history until it is edited.
    if (this.back) return none;
    const typed = this.text.join("");
    let found = typed.match(/^\/(\S*)$/);
    if (found) {
      const name = found[1];
      const matching = this.options.commands.filter((c) => c.name.startsWith(name));
      // What is held back still shows once nothing else matches what you typed.
      const useful = matching.filter((c) => !c.minor && (c.when?.() ?? true));
      const items = (useful.length ? useful : matching)
        .sort((a, b) => Number(b.name === name) - Number(a.name === name))
        .map((c) => ({ label: `/${c.name}`, hint: c.hint, line: `/${c.name}`, command: c }));
      return { items, usage: "", enterAccepts: true };
    }
    found = typed.match(/^\/(\S+) (.*)$/);
    const command = found && this.options.commands.find((c) => c.name === found![1]);
    if (!found || !command?.args) return none;
    const before = command.wholeLine ? [] : found[2].split(/ +/);
    const current = command.wholeLine ? found[2] : before.pop()!;
    const { choices, usage } = command.args(before.filter(Boolean));
    const items = choices
      // Names can come from a project's files, so odd ones are left out.
      .filter((c) => printable(c.text) && c.text.startsWith(current) && c.text !== current)
      .map((c) => ({ label: c.text, hint: clean(c.hint ?? ""), line: typed.slice(0, typed.length - current.length) + c.text }));
    // A word that is already complete is sent as it is, even if a longer one also fits.
    const whole = choices.some((c) => c.text === current);
    return {
      items,
      usage: current ? "" : (usage ?? ""),
      enterAccepts: !command.wholeLine && !whole && (current !== "" || this.arrowed),
    };
  }

  /** The grey text after the cursor. */
  private ghost(menu: Menu): string {
    if (this.at !== this.text.length) return "";
    const typed = this.text.join("");
    const item = menu.items[this.picked];
    if (!item) return menu.usage;
    return item.line.startsWith(typed) ? item.line.slice(typed.length) : "";
  }

  /** Takes the suggestion. False when there is nothing to take. */
  private accept(): boolean {
    if (!this.text.length && this.suggestion) {
      this.set(this.suggestion);
      return true;
    }
    const menu = this.menu();
    const item = menu.items[this.picked];
    if (!item) return false;
    const command = item.command;
    const open = command ? true : !this.options.commands.find((c) => item.line.startsWith(`/${c.name} `))?.wholeLine;
    this.set(open ? `${item.line} ` : item.line);
    this.picked = 0;
    this.arrowed = false;
    return true;
  }

  private frame(): string {
    if (this.asking) return this.questionFrame();
    const { paint, output } = this.options;
    const size = this.columns - 1;
    const height = output.rows || 30;
    const view = this.options.view(size);
    const inner = size - 6;

    const typed: string[] = [""];
    let cursor = { row: 0, col: 0 };
    let used = 0;
    for (let i = 0; i <= this.text.length; i++) {
      const char = this.text[i];
      const wide = char && char !== "\n" ? charWidth(char) : 1;
      if (char !== "\n" && used + wide > inner && (char || i === this.at)) {
        typed.push("");
        used = 0;
      }
      if (i === this.at) cursor = { row: typed.length - 1, col: used };
      if (char === undefined) break;
      if (char === "\n") {
        typed.push("");
        used = 0;
      } else {
        typed[typed.length - 1] += char;
        used += wide;
      }
    }
    const room = Math.max(1, Math.min(8, height - 14));
    const first = Math.max(0, cursor.row - room + 1);

    const below: string[] = [];
    const menu = this.menu();
    const found = menu.items;
    this.picked = Math.max(0, Math.min(this.picked, found.length - 1));
    if (found.length) {
      const rows = Math.max(4, Math.min(12, height - 14));
      const top = Math.max(0, Math.min(this.picked - rows + 1, found.length - rows));
      const listed = found.slice(top, top + rows);
      const column = Math.min(Math.max(8, ...listed.map((item) => width(item.label))), Math.floor(size / 2));
      for (const [i, item] of listed.entries()) {
        const on = top + i === this.picked;
        const name = pad(fit(item.label, column), column);
        const hint = fit(item.hint, Math.max(0, size - column - 8));
        below.push(`${on ? paint("amber", "  ▸ ", true) : "    "}${paint(on ? "blue" : "gray", name, on)}  ${paint("gray", hint)}`);
      }
      const rest = found.length - top - listed.length;
      if (rest > 0) below.push(paint("gray", `    ${rest} more below (↓)`));
    } else {
      const left = fit(this.leaving ? "Press Ctrl+C again to leave" : view.hint, size - 2);
      const right = view.right && width(left) + width(view.right) + 6 <= size ? view.right : "";
      const gap = " ".repeat(Math.max(0, size - 4 - width(left) - width(right)));
      below.push(`  ${paint(this.leaving ? "amber" : "gray", left)}${right ? gap + paint("gray", right) : ""}`);
    }

    this.suggestion = view.suggestion && printable(view.suggestion) ? view.suggestion : "";
    const ghost = this.ghost(menu);
    if (ghost && cursor.row === typed.length - 1) {
      const space = inner - width(typed[cursor.row]);
      if (space > 1) typed[cursor.row] += paint("gray", fit(ghost, space));
    }

    const shown = typed.slice(first, first + room);
    const status = view.status.slice(0, Math.max(0, height - shown.length - below.length - 5));
    const tone = view.asking ? "amber" : "blue";
    const edge = (text: string) => paint(tone, text);
    const boxed = shown.map((line, i) => {
      const mark = first + i === 0 ? paint(tone, view.asking ? "? " : "ϟ ", true) : "  ";
      const body = this.text.length ? line : paint("gray", fit(clean(view.placeholder), inner));
      return `${edge("│")} ${mark}${pad(body, inner)} ${edge("│")}`;
    });
    const content = ["", ...status, ...(status.length ? [""] : []), edge(`╭${"─".repeat(size - 2)}╮`), ...boxed, edge(`╰${"─".repeat(size - 2)}╯`), ...below];
    // Blank rows push the input to the bottom until there is enough to fill the window.
    const banner = view.banner ?? [];
    const taken = banner.length + content.length;
    const gap = output.rows ? Math.max(0, height - this.top - taken) : 0;
    if (output.rows) this.top = Math.max(0, Math.min(this.top, height - taken));
    const lines = [...banner, ...Array<string>(gap).fill(""), ...content];

    this.widths = lines.map(width);
    this.cursorRow = banner.length + gap + 1 + status.length + (status.length ? 1 : 0) + 1 + (cursor.row - first);
    this.cursorCol = 4 + cursor.col;
    this.drawn = true;
    const up = lines.length - 1 - this.cursorRow;
    return `${lines.join("\n")}${up ? `${ESC}[${up}A` : ""}\r${ESC}[${this.cursorCol}C`;
  }

  private set(text: string): void {
    this.text = [...text];
    this.at = this.text.length;
  }

  private insert(text: string): void {
    const chars = [...text];
    this.text.splice(this.at, 0, ...chars);
    this.at += chars.length;
    this.edited();
  }

  private edited(): void {
    this.picked = this.back = 0;
    this.arrowed = false;
  }

  private send(): void {
    const menu = this.menu();
    const item = menu.items[this.picked];
    if (item && menu.enterAccepts) {
      if (!item.command) {
        this.accept();
        return this.refresh();
      }
      this.set(item.line);
      if (item.command.needsArgs) {
        this.insert(" ");
        return this.refresh();
      }
    }
    const line = this.text.join("");
    if (line.trim() && this.history.at(-1) !== line) this.history.push(line);
    this.set("");
    this.edited();
    this.options.submit(line);
    this.refresh();
  }

  private browse(step: number): void {
    const next = Math.min(this.history.length, Math.max(0, this.back + step));
    if (next === this.back) return;
    if (this.back === 0) this.draft = this.text;
    this.back = next;
    this.set(next ? this.history[this.history.length - next] : this.draft.join(""));
  }

  private interrupted(): void {
    if (this.options.interrupt()) return;
    if (this.text.length) return this.set("");
    if (this.leaving) return this.close();
    this.leaving = setTimeout(() => {
      this.leaving = undefined;
      this.refresh();
    }, 2000);
    this.leaving.unref();
  }

  private onKey = (str: string | undefined, key: Key | undefined): void => {
    this.options.touched?.();
    const name = key?.name ?? "";
    const previous = this.lastKey;
    this.lastKey = name;
    if (this.full) {
      if ((key?.ctrl && name === "c") || this.full.key(name, str ?? "")) return this.leaveFull();
      return this.refresh();
    }
    if (name === "paste-start") return void (this.pasting = true);
    if (name === "paste-end") {
      this.pasting = false;
      return this.refresh();
    }
    if (this.pasting) {
      if (name === "return") this.insert("\n");
      else if (name === "enter") previous === "return" || this.insert("\n");
      else if (str) this.insert(str === "\t" ? "  " : str.replace(/[\u0000-\u001f\u007f]/g, ""));
      return;
    }
    // The second half of a CRLF is not a second Enter.
    if (this.asking && !(name === "enter" && previous === "return") && this.answerKey(name, str, Boolean(key?.ctrl))) return;
    if (name === "tab" && key?.shift && !this.asking) {
      this.options.cycle?.();
      return this.refresh();
    }
    if (name === "return" || name === "enter") {
      // Only a typed answer gets this far while a question is open.
      if (this.asking) return;
      if (key?.ctrl && !key.meta) return this.insert("\n");
      if (name === "return") return this.send();
      return previous === "return" ? undefined : this.send();
    }

    const found = this.asking ? [] : this.menu().items;
    if (this.asking && (name === "tab" || name === "up" || name === "down")) return;
    if (key?.ctrl && !key.meta) {
      if (name === "c") this.interrupted();
      else if (name === "d" && !this.text.length) return this.close();
      else if (name === "l") this.wipe();
      else if (name === "a") this.at = 0;
      else if (name === "e") this.at = this.text.length;
      else if (name === "u") {
        this.text.splice(0, this.at);
        this.at = 0;
        this.edited();
      } else if (name === "w") {
        let from = this.at;
        while (from && this.text[from - 1] === " ") from--;
        while (from && this.text[from - 1] !== " ") from--;
        this.text.splice(from, this.at - from);
        this.at = from;
        this.edited();
      }
      return this.refresh();
    }
    if (name === "escape") {
      if (this.text.length) this.set("");
      else this.options.interrupt();
    } else if (name === "tab") {
      this.accept();
    } else if (name === "right" && this.at === this.text.length && !this.asking) {
      this.accept();
    } else if (name === "up") {
      if (found.length) {
        this.picked = (this.picked + found.length - 1) % found.length;
        this.arrowed = true;
      } else this.browse(1);
    } else if (name === "down") {
      if (found.length) {
        this.picked = (this.picked + 1) % found.length;
        this.arrowed = true;
      } else this.browse(-1);
    } else if (name === "left") this.at = Math.max(0, this.at - 1);
    else if (name === "right") this.at = Math.min(this.text.length, this.at + 1);
    else if (name === "home") this.at = 0;
    else if (name === "end") this.at = this.text.length;
    else if (name === "backspace") {
      if (this.at) this.text.splice(--this.at, 1);
      this.edited();
    } else if (name === "delete") {
      this.text.splice(this.at, 1);
      this.edited();
    }
    else if (str && !key?.meta && str >= " ") this.insert(str);
    this.refresh();
  };

  /** Wraps plain text to the window, for the scrolling part. */
  wrap(text: string, indent: number): string[] {
    return wrap(text, this.columns - 1 - indent);
  }
}
