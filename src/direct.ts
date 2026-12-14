/** A call outside a run: solo mode, the spec interview and your sub-agents. Only solo writes. */
import { lstatSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { splitSpec, type Config } from "./config.ts";
import type { Feed } from "./feed.ts";
import { git, isGit, tryGit } from "./git.ts";
import { isSecret } from "./refs.ts";
import * as shadow from "./shadow.ts";
import { logCall, runDir } from "./store.ts";
import { noUsage, type Permit, type ToolCall, type Adapter, type AgentResult, type Call, type Role } from "./types.ts";

export interface Direct {
  config: Config;
  adapters: Record<string, Adapter>;
  repo: string;
  /** Groups these calls in the usage log. */
  id: string;
  role: Role;
  model: string;
  prompt: string;
  sessionId?: string;
  /** The pane it shows in. */
  key: string;
  title: string;
  feed: Feed;
  signal: AbortSignal;
  onCall?: (call: Call) => void;
  /** Agent mode: real tools in the folder, each ask decided here. */
  permit?: Permit;
  onTool?: (call: ToolCall) => void;
  /** A copy to work in. Without one it reads your folder, and gets no shell. */
  copy?: string;
}

/**
 * A private copy for the planner, so a shell never starts in your folder. `changed`
 * says whether your folder moved anyway. Undefined when it is too big to copy.
 */
export async function lookCopy(repo: string, id: string): Promise<{ dir: string; changed: () => Promise<boolean> } | undefined> {
  const dir = join(runDir(id), "seed");
  try {
    // Nothing listed can mean a parent repository ignores this folder.
    const tracked = await shadow.gitFiles(repo);
    const files = tracked?.length ? tracked : shadow.listFiles(repo);
    await shadow.seed(repo, dir, files.filter((file) => !isSecret(basename(file))));
    const before = await shadow.folderStatus(dir, repo);
    return { dir, changed: async () => (await shadow.folderStatus(dir, repo)) !== before };
  } catch {
    return undefined;
  }
}

async function once(d: Direct, spec: string, sessionId: string | undefined): Promise<AgentResult> {
  const started = Date.now();
  const abort = new AbortController();
  const stop = () => abort.abort();
  d.signal.addEventListener("abort", stop, { once: true });
  if (d.signal.aborted) stop();
  const seat = d.feed.start({ key: d.key, role: d.role, model: spec, title: d.title }, stop);
  let result: AgentResult;
  try {
    const [name, model] = splitSpec(spec);
    const adapter = d.adapters[name];
    if (!adapter) throw new Error(`There is no "${name}" adapter.`);
    const { callMinutes, idleMinutes } = d.config.limits;
    const effort = d.config.effort[d.role === "plan" || d.role === "work" ? "lead" : d.role === "review" ? "reviewer" : "workers"];
    result = await adapter.run({ role: d.role, prompt: d.prompt, cwd: d.copy ?? d.repo, shell: Boolean(d.copy) && d.role === "plan", mcp: d.role === "plan" || d.role === "work", model, sessionId, effort, timeoutMs: callMinutes * 60_000, idleMs: idleMinutes * 60_000, signal: abort.signal, permit: d.permit, onEvent: (event) => (event.kind === "call" ? d.onTool?.(event) : seat.event(event)) });
  } catch (error) {
    result = { ok: false, text: "", usage: noUsage(), error: (error as Error).message };
  }
  d.signal.removeEventListener("abort", stop);
  const call = { role: d.role, model: spec, usage: result.usage, ok: result.ok, seconds: Math.round((Date.now() - started) / 1000) };
  d.onCall?.(call);
  seat.done(result.ok, result.ok ? result.text : (result.error ?? ""));
  logCall({ repo: d.repo, id: d.id }, call);
  return result;
}

const REVIEW_MAX = 60_000;

/** Your uncommitted work as one diff, without secrets. Undefined when there is none. */
export async function uncommitted(repo: string): Promise<string | undefined> {
  if (!(await isGit(repo))) throw new Error("Review needs a git project: it reads what you have not committed.");
  const committed = (await tryGit(repo, "rev-parse", "--verify", "-q", "HEAD")).code === 0;
  const names = async (...args: string[]) =>
    (await tryGit(repo, ...args)).stdout.split("\0").filter((file) => file && !isSecret(basename(file)) && !file.startsWith(".kanmuru/specs/"));
  const changed = committed ? await names("diff", "--name-only", "--relative", "-z", "HEAD") : [];
  const fresh = await names("ls-files", "-z", "--others", "--exclude-standard", ...(committed ? [] : ["--cached"]));
  let text = changed.length ? await git(repo, "diff", "--no-ext-diff", "--no-textconv", "--relative", "HEAD", "--", ...changed.slice(0, 200).map((file) => `:(literal)${file}`)) : "";
  for (const file of fresh) {
    if (text.length > REVIEW_MAX) break;
    try {
      const info = lstatSync(join(repo, file));
      if (!info.isFile()) continue;
      const content = info.size < 20_000 ? readFileSync(join(repo, file), "utf8") : undefined;
      text += `\n--- new file: ${file}${content === undefined || content.includes("\0") ? " (not shown)" : `\n${content}`}`;
    } catch {
      // Gone or unreadable since git listed it.
    }
  }
  if (!text.trim()) return undefined;
  return text.length > REVIEW_MAX ? `${text.slice(0, REVIEW_MAX)}\n(cut at ${REVIEW_MAX} characters: read the files for the rest)` : text;
}

/** A lead or critic that hangs or is skipped is replaced by the spare model. */
export async function direct(d: Direct): Promise<AgentResult> {
  const first = await once(d, d.model, d.sessionId);
  const spare = d.config.fallback;
  if (!first.hung || d.role === "side" || d.role === "work" || d.model === spare || d.signal.aborted) return { ...first, ran: d.model };
  return { ...(await once(d, spare, undefined)), ran: spare };
}
