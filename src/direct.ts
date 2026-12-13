/** A read-only call outside a run: the spec interview and your sub-agents. */
import { splitSpec, type Config } from "./config.ts";
import type { Feed } from "./feed.ts";
import { logCall } from "./store.ts";
import { noUsage, type Adapter, type AgentResult, type Call, type Role } from "./types.ts";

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
    const effort = d.role === "plan" ? d.config.effort.lead : d.config.effort.workers;
    result = await adapter.run({ role: d.role, prompt: d.prompt, cwd: d.repo, model, sessionId, effort, timeoutMs: callMinutes * 60_000, idleMs: idleMinutes * 60_000, signal: abort.signal, onEvent: seat.event });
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

/** A lead that hangs or is skipped is replaced by the spare model. */
export async function direct(d: Direct): Promise<AgentResult> {
  const first = await once(d, d.model, d.sessionId);
  const spare = d.config.fallback;
  if (!first.hung || d.role !== "plan" || d.model === spare || d.signal.aborted) return first;
  return once({ ...d, key: d.key }, spare, undefined);
}
