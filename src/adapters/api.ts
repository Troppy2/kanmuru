/**
 * Real tools for any model behind an OpenAI-compatible chat API (Groq, OpenRouter, Gemini):
 * Kanmuru runs the loop itself. The model calls a tool, Kanmuru asks the permit, runs it,
 * sends back the output, and goes on until the model answers without a tool.
 */
import { randomUUID } from "node:crypto";
import { runTool, TOOL_SPECS } from "../tools.ts";
import { addUsage, noUsage, type AgentRequest, type AgentResult } from "../types.ts";

export interface Api {
  name: string;
  baseUrl: string;
  key?: string;
  /** Where to get a key, for the error when there is none. */
  keyHint: string;
}

type Message = { role: string; content?: string | null; tool_calls?: any[]; tool_call_id?: string };

/** Conversations kept in memory, so a follow-up resumes with everything said. */
const sessions = new Map<string, Message[]>();
/** A loop that never ends is a bug in the model, not work: stop it here. */
const MAX_STEPS = 60;

const SYSTEM = "You are a coding agent working in the user's folder through tools: read, write, edit, grep, glob and bash. Use them to do the task: run what you write, read the output, fix errors and run again until it works. Paths are relative to the folder. When done, reply briefly without calling a tool.";

export async function apiAgent(api: Api, request: AgentRequest, fetcher: typeof fetch = fetch): Promise<AgentResult> {
  if (!api.key) return { ok: false, text: "", usage: noUsage(), error: `${api.name} needs an API key: ${api.keyHint}` };
  const sessionId = request.sessionId && sessions.has(request.sessionId) ? request.sessionId : randomUUID();
  const messages = sessions.get(sessionId) ?? [{ role: "system", content: SYSTEM }];
  sessions.set(sessionId, messages);
  messages.push({ role: "user", content: request.images?.length ? `${request.prompt}\n\nAttached pictures: ${request.images.join(", ")}` : request.prompt });
  let usage = noUsage();
  const deadline = Date.now() + request.timeoutMs;
  for (let step = 0; step < MAX_STEPS; step++) {
    if (request.signal?.aborted) return { ok: false, text: "", sessionId, usage, error: `${api.name} was stopped.`, hung: true };
    if (Date.now() > deadline) return { ok: false, text: "", sessionId, usage, error: `${api.name} timed out.`, hung: true };
    let reply: Response;
    try {
      reply = await fetcher(`${api.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${api.key}`, "content-type": "application/json" },
        body: JSON.stringify({ model: request.model, messages, tools: TOOL_SPECS.map((spec) => ({ type: "function", function: spec })) }),
        signal: request.signal ? AbortSignal.any([request.signal, AbortSignal.timeout(request.idleMs ?? request.timeoutMs)]) : AbortSignal.timeout(request.idleMs ?? request.timeoutMs),
      });
    } catch (error) {
      return { ok: false, text: "", sessionId, usage, error: `${api.name}: ${(error as Error).message}`, hung: true };
    }
    if (!reply.ok) return { ok: false, text: "", sessionId, usage, error: `${api.name} said ${reply.status}: ${(await reply.text()).slice(0, 400)}` };
    const data = (await reply.json()) as Record<string, any>;
    const u = data.usage ?? {};
    usage = addUsage(usage, { input: u.prompt_tokens ?? 0, output: u.completion_tokens ?? 0, cacheRead: u.prompt_tokens_details?.cached_tokens ?? 0, cacheWrite: 0, costUsd: 0 });
    request.onEvent?.({ kind: "usage", usage });
    const message = data.choices?.[0]?.message as Message | undefined;
    if (!message) return { ok: false, text: "", sessionId, usage, error: `${api.name} gave no reply.` };
    messages.push({ role: "assistant", content: message.content ?? "", ...(message.tool_calls?.length ? { tool_calls: message.tool_calls } : {}) });
    if (message.content) request.onEvent?.({ kind: "say", text: `${message.content}\n` });
    if (!message.tool_calls?.length) return { ok: true, text: message.content ?? "", sessionId, usage };
    for (const call of message.tool_calls) {
      const name = String(call.function?.name ?? "");
      let input: Record<string, unknown> = {};
      try {
        input = JSON.parse(call.function?.arguments || "{}");
      } catch {
        // Bad arguments: the tool says so.
      }
      const id = String(call.id ?? randomUUID());
      request.onEvent?.({ kind: "tool", text: `${name} ${String(input.path ?? input.command ?? input.pattern ?? "")}`.trim() });
      request.onEvent?.({ kind: "call", id, name, input, status: "running" });
      const done = await runTool(name, input, { cwd: request.cwd, permit: request.permit, signal: request.signal, timeoutMs: Math.max(1000, deadline - Date.now()) });
      request.onEvent?.({ kind: "call", id, name, input, status: done.error ? "error" : "ok", output: done.output });
      messages.push({ role: "tool", tool_call_id: id, content: done.output });
    }
  }
  return { ok: false, text: "", sessionId, usage, error: `${api.name} kept calling tools without finishing (${MAX_STEPS} steps).` };
}
