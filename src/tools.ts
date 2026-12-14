/**
 * Kanmuru's own tools, for models that only speak an API: read, write, edit, search,
 * list and run. Each one is asked about through the same permit as Claude Code's and
 * OpenCode's, so the rules are the same whichever model is working.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { noPushEnv } from "./git.ts";
import { runProcess } from "./proc.ts";
import { isSecret } from "./refs.ts";
import type { Permit } from "./types.ts";

/** OpenAI-style function definitions. */
export const TOOL_SPECS = [
  {
    name: "read",
    description: "Read a text file. Lines are numbered.",
    parameters: { type: "object", properties: { path: { type: "string" }, offset: { type: "number", description: "first line, from 1" }, limit: { type: "number" } }, required: ["path"] },
  },
  {
    name: "write",
    description: "Create or overwrite a file with the given content.",
    parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] },
  },
  {
    name: "edit",
    description: "Replace old_string with new_string in a file. old_string must occur exactly once.",
    parameters: { type: "object", properties: { path: { type: "string" }, old_string: { type: "string" }, new_string: { type: "string" } }, required: ["path", "old_string", "new_string"] },
  },
  {
    name: "grep",
    description: "Search file contents with a regular expression. Returns path:line: text.",
    parameters: { type: "object", properties: { pattern: { type: "string" }, path: { type: "string", description: "folder or file, default the project" }, glob: { type: "string", description: "only files whose name matches, e.g. *.ts" } }, required: ["pattern"] },
  },
  {
    name: "glob",
    description: "List files whose path matches a pattern such as src/**/*.ts.",
    parameters: { type: "object", properties: { pattern: { type: "string" } }, required: ["pattern"] },
  },
  {
    name: "bash",
    description: "Run a shell command in the project folder and get its output. The user may be asked first.",
    parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
  },
] as const;

const MAX_OUT = 30_000;
const SKIP = new Set([".git", "node_modules", ".venv", "__pycache__", "dist", "build"]);
const cut = (text: string) => (text.length > MAX_OUT ? `${text.slice(0, MAX_OUT)}\n... (${text.length - MAX_OUT} more characters cut)` : text);

/** "src/**\/*.ts" as a regular expression over a relative path with forward slashes. */
export function globToRegex(pattern: string): RegExp {
  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "*" && pattern[i + 1] === "*") {
      out += pattern[i + 2] === "/" ? "(?:.*/)?" : ".*";
      i += pattern[i + 2] === "/" ? 2 : 1;
    } else if (c === "*") out += "[^/]*";
    else if (c === "?") out += "[^/]";
    else out += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${out}$`, "i");
}

function walk(root: string, each: (rel: string, full: string) => boolean | void, limit = 20_000): void {
  let seen = 0;
  const go = (dir: string): boolean => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const entry of entries) {
      if (++seen > limit) return true;
      if (entry.isSymbolicLink() || SKIP.has(entry.name)) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (go(full)) return true;
      } else if (each(relative(root, full).replace(/\\/g, "/"), full) === true) return true;
    }
    return false;
  };
  go(root);
}

export interface ToolContext {
  cwd: string;
  permit?: Permit;
  signal?: AbortSignal;
  timeoutMs: number;
}

/** Runs one tool. Returns what the model sees, and whether it failed. */
export async function runTool(name: string, raw: Record<string, unknown>, ctx: ToolContext): Promise<{ output: string; error: boolean }> {
  const fail = (output: string) => ({ output, error: true });
  // The permit sees the same names Claude Code uses.
  const shown = name === "bash" ? "Bash" : name === "grep" ? "Grep" : name === "glob" ? "Glob" : name[0].toUpperCase() + name.slice(1);
  const asked = { ...raw, ...(typeof raw.path === "string" ? { file_path: resolve(ctx.cwd, raw.path) } : {}) };
  if (!ctx.permit) return fail("No tools here.");
  const verdict = await ctx.permit(shown, asked, { canRewrite: true });
  if (!verdict.allow) return fail(verdict.reason ?? "Not allowed.");
  const input = { ...raw, ...(verdict.input ?? {}) };
  const path = typeof input.path === "string" ? resolve(ctx.cwd, input.path) : ctx.cwd;
  try {
    switch (name) {
      case "read": {
        const lines = readFileSync(path, "utf8").split("\n");
        const from = Math.max(1, Number(input.offset) || 1);
        const count = Math.max(1, Number(input.limit) || 2000);
        return { output: cut(lines.slice(from - 1, from - 1 + count).map((line, i) => `${from + i}\t${line}`).join("\n")), error: false };
      }
      case "write": {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, String(input.content ?? ""));
        return { output: `Wrote ${relative(ctx.cwd, path)}.`, error: false };
      }
      case "edit": {
        const text = readFileSync(path, "utf8");
        const old = String(input.old_string ?? "");
        const count = old ? text.split(old).length - 1 : 0;
        if (count !== 1) return fail(count === 0 ? "old_string was not found." : `old_string occurs ${count} times; give more of the text around it.`);
        writeFileSync(path, text.replace(old, () => String(input.new_string ?? "")));
        return { output: `Edited ${relative(ctx.cwd, path)}.`, error: false };
      }
      case "grep": {
        const regex = new RegExp(String(input.pattern), "i");
        const only = typeof input.glob === "string" && !input.glob.startsWith("!") ? globToRegex(input.glob.includes("/") ? input.glob : `**/${input.glob}`) : undefined;
        const hits: string[] = [];
        const search = (rel: string, full: string) => {
          const name = rel.split("/").pop()!;
          if (isSecret(name) || (only && !only.test(rel))) return;
          if (statSync(full).size > 1_000_000) return;
          const text = readFileSync(full, "utf8");
          if (text.includes("\0")) return;
          text.split("\n").forEach((line, i) => regex.test(line) && hits.push(`${rel}:${i + 1}: ${line.slice(0, 300)}`));
          return hits.length > 500;
        };
        if (existsSync(path) && statSync(path).isFile()) search(relative(ctx.cwd, path), path);
        else walk(path, search);
        return { output: hits.length ? cut(hits.join("\n")) : "No matches.", error: false };
      }
      case "glob": {
        const regex = globToRegex(String(input.pattern));
        const found: string[] = [];
        walk(ctx.cwd, (rel) => {
          if (regex.test(rel)) found.push(rel);
          return found.length > 1000;
        });
        return { output: found.length ? found.join("\n") : "No files match.", error: false };
      }
      case "bash": {
        const done = await runProcess(String(input.command), [], { cwd: ctx.cwd, shell: true, timeoutMs: ctx.timeoutMs, signal: ctx.signal, env: noPushEnv() });
        const out = `${done.stdout}${done.stderr ? `\n${done.stderr}` : ""}`.trim();
        if (done.timedOut) return fail(`Timed out.\n${cut(out)}`);
        return { output: cut(`${out || "(no output)"}${done.code === 0 ? "" : `\nexit code ${done.code}`}`), error: done.code !== 0 };
      }
    }
    return fail(`There is no tool "${name}".`);
  } catch (error) {
    return fail((error as Error).message);
  }
}
