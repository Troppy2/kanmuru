/**
 * One permission policy for every model that uses real tools in your folder.
 * Secrets are refused, work inside the folder goes ahead, and commands or anything
 * outside the folder are asked: once, for this session, or not at all.
 */
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { tryGit } from "./git.ts";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { isReadOnly } from "./config.ts";
import { isSecret } from "./refs.ts";

/** What a model wants to do, in one shape for every harness. */
export interface ToolAsk {
  /** The tool's own name, such as Bash, Edit or read. */
  tool: string;
  /** A command to run, for a shell tool. */
  command?: string;
  /** Files it would touch. */
  paths: string[];
}

export type Verdict = { allow: true } | { allow: false; reason: string } | { ask: true; command?: string; path?: string; always: boolean };

export const ONCE = "Yes, once";
export const SESSION = "Yes, for this session";
export const DENY = "No";

const PUSH = /\bgit\b[^\n]*\bpush\b/i;
/** A command that names a secret file anywhere. */
const SECRET_WORD = /(^|[\s"'\\/=])(\.env(\.[\w-]+)?|id_(rsa|ed25519|ecdsa)|[\w.-]+\.(pem|key|pfx|p12))(?=$|[\s"'])/i;

const SHELLS = new Set(["bash", "shell", "powershell", "cmd", "exec", "run", "terminal"]);
const READS = new Set(["read", "grep", "glob", "list", "ls", "ripgrep", "notebookread", "todowrite", "todoread"]);
const EDITS = new Set(["edit", "write", "multiedit", "notebookedit", "patch", "apply_patch"]);

export const isShell = (tool: string) => SHELLS.has(tool.toLowerCase());

/** The real place, links followed, through the nearest part that exists. */
function real(path: string): string {
  let at = resolve(path);
  const rest: string[] = [];
  while (!existsSync(at) && dirname(at) !== at) {
    rest.unshift(basename(at));
    at = dirname(at);
  }
  try {
    return join(realpathSync.native(at), ...rest);
  } catch {
    return resolve(path);
  }
}

const inside = (root: string, path: string) => {
  const from = relative(real(root), real(resolve(root, path)));
  return from === "" || (!from.startsWith("..") && !isAbsolute(from));
};

/** Pulls the command and file paths out of a tool's input, whatever the harness called them. */
export function toolAsk(tool: string, input: Record<string, unknown> = {}): ToolAsk {
  const text = (key: string) => (typeof input[key] === "string" ? (input[key] as string) : undefined);
  const command = isShell(tool) ? text("command") ?? text("cmd") : undefined;
  const paths = ["file_path", "filePath", "path", "notebook_path", "filepath"].map(text).filter((p): p is string => Boolean(p));
  if (Array.isArray(input.paths)) paths.push(...input.paths.filter((p): p is string => typeof p === "string" && p !== ""));
  return { tool, command, paths };
}

/** Remembers "for this session" answers. */
export class Permits {
  repo: string;
  commands = new Set<string>();
  /** Every command for the rest of the session. */
  allCommands = false;
  outside = new Set<string>();
  /** Bypass: nothing is asked except pushing and changing git's own files. Secrets stay refused. */
  bypass = false;

  constructor(repo: string, shared?: Permits) {
    this.repo = repo;
    // A worker's copy shares your session answers about commands and outside paths.
    if (shared) {
      this.commands = shared.commands;
      this.outside = shared.outside;
      this.bypass = shared.bypass;
    }
  }

  /** The same answers, for a copy of the project somewhere else. */
  forFolder(dir: string): Permits {
    return new Permits(dir, this);
  }

  decide(ask: ToolAsk): Verdict {
    const name = ask.tool.toLowerCase();
    for (const path of ask.paths) {
      if (isSecret(basename(path))) return { allow: false, reason: `${basename(path)} holds secrets, so it stays closed.` };
    }
    if (ask.command !== undefined || isShell(name)) {
      const command = (ask.command ?? "").trim();
      if (SECRET_WORD.test(command)) return { allow: false, reason: "That command touches a secrets file, so it was not run." };
      // Pushing publishes: it is asked every time, and never remembered.
      if (PUSH.test(command)) return { ask: true, command, always: true };
      if (this.bypass) return { allow: true };
      if (isReadOnly(command)) return { allow: true };
      if (this.allCommands || this.commands.has(command)) return { allow: true };
      return { ask: true, command, always: false };
    }
    const away = this.bypass ? undefined : ask.paths.find((path) => !inside(this.repo, path));
    if (away) {
      const full = resolve(this.repo, away);
      if (this.outside.has(full)) return { allow: true };
      return { ask: true, path: full, always: false };
    }
    // Git hooks and config can start programs, so changing them is always asked.
    const gitFile = ask.paths.find((path) => relative(real(this.repo), real(resolve(this.repo, path))).split(/[\\/]/)[0].toLowerCase() === ".git");
    if (gitFile && !READS.has(name)) return { ask: true, path: resolve(this.repo, gitFile), always: true };
    if (READS.has(name) || this.bypass) return { allow: true };
    // An edit that names no file cannot be checked, so it is asked.
    if (EDITS.has(name) && ask.paths.length) return { allow: true };
    // A tool we do not know: ask rather than guess.
    return { ask: true, always: false };
  }

  /** Records your answer, and says whether the tool may go ahead. */
  answer(verdict: Verdict, reply: string | undefined): boolean {
    if (!("ask" in verdict)) return verdict.allow;
    if (reply === SESSION && !verdict.always) {
      if (verdict.command !== undefined) this.commands.add(verdict.command);
      if (verdict.path) this.outside.add(verdict.path);
    }
    return reply === ONCE || reply === SESSION;
  }
}

/** The choices for a question. "No" comes first so Enter never runs something unread. */
export const choices = (verdict: Verdict) => [
  { label: DENY, description: "it does not run" },
  { label: ONCE, description: "this time only" },
  ...("ask" in verdict && verdict.always ? [] : [{ label: SESSION, description: "until you close this session" }]),
];

/** A small unified-looking diff for an edit or a new file, so you can see what changed. */
export function diffOf(tool: string, input: Record<string, unknown>): string | undefined {
  const str = (key: string) => (typeof input[key] === "string" ? (input[key] as string) : undefined);
  const path = str("file_path") ?? str("filePath") ?? str("path") ?? "";
  const lines = (text: string, mark: string) => text.split("\n").map((line) => `${mark}${line}`);
  const name = tool.toLowerCase();
  let body: string[];
  if (name === "edit" && str("old_string") !== undefined) body = [...lines(str("old_string")!, "-"), ...lines(str("new_string") ?? "", "+")];
  else if (name === "edit" && str("oldString") !== undefined) body = [...lines(str("oldString")!, "-"), ...lines(str("newString") ?? "", "+")];
  else if (name === "write" && str("content") !== undefined) body = lines(str("content")!, "+");
  else return undefined;
  const cut = body.length > 400 ? [...body.slice(0, 400), `... ${body.length - 400} more lines`] : body;
  return [`--- ${path}`, `+++ ${path}`, ...cut].join("\n");
}

/** Never searched: key and environment files. A ripgrep glob that leaves them out. */
export const NO_SECRETS = "!{.env,.env.*,*.pem,*.key,*.pfx,*.p12,id_rsa*,id_ed25519*,id_ecdsa*,.npmrc,.netrc}";

/**
 * A content search could print a secret file. Searches get a glob that leaves secrets out;
 * one that only looks at secrets is refused.
 */
export function guardSearch(tool: string, input: Record<string, unknown>): { input: Record<string, unknown> } | { reason: string } {
  if (tool.toLowerCase() !== "grep") return { input };
  const glob = typeof input.glob === "string" ? input.glob : typeof input.include === "string" ? input.include : undefined;
  if (glob && /(^|[\\/{,])(\.env|id_(rsa|ed25519|ecdsa))|\.(pem|key|pfx|p12)\b/i.test(glob) && !glob.startsWith("!")) return { reason: "Searching secrets files is not allowed." };
  return { input: glob ? input : { ...input, glob: NO_SECRETS } };
}

/**
 * Secret files a search here would read: ripgrep skips what git ignores, so those are left out.
 * Searches cannot be rewritten everywhere (OpenCode), so this says whether one is safe as it is.
 */
export async function searchableSecrets(repo: string, limit = 20_000): Promise<string[]> {
  const found: string[] = [];
  let seen = 0;
  const walk = (dir: string, rel: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (++seen > limit) return;
      if (entry.isSymbolicLink() || [".git", "node_modules"].includes(entry.name)) continue;
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(join(dir, entry.name), path);
      else if (isSecret(entry.name)) found.push(path);
    }
  };
  walk(repo, "");
  if (!found.length) return found;
  const ignored = await tryGit(repo, "check-ignore", "--", ...found.slice(0, 200)).catch(() => ({ stdout: "" }));
  const skip = new Set(ignored.stdout.split(/\r?\n/).filter(Boolean).map((p) => p.replace(/\\/g, "/")));
  return found.filter((path) => !skip.has(path));
}
