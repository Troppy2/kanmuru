import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Config } from "../config.ts";
import { noPushEnv } from "../git.ts";
import { runProcess, type ProcOptions } from "../proc.ts";
import { addUsage, noUsage, type Adapter, type AgentEvent, type AgentRequest, type AgentResult, type Usage } from "../types.ts";

const READ_TOOLS = "Read,Grep,Glob";
/** Agent mode: everything, with each ask sent to Kanmuru. */
const AGENT_TOOLS = "Read,Write,Edit,Grep,Glob,Bash";
const SECRETS = ["Read(./**/.env)", "Read(./**/.env.*)", "Read(./**/*.pem)", "Read(./**/*.key)", "Read(./**/id_rsa*)", "Read(./**/id_ed25519*)"];
/** No shell: workers cannot push, delete or run anything. */
const WORK_TOOLS = "Read,Edit,Write,Grep,Glob";

/** A real shell, when you allow it and the caller put this model in a copy. */
export const hasShell = (request: AgentRequest, config: Config) => config.shell === "allow" && request.shell === true;

export function claudeArgs(request: AgentRequest, config: Config, mcpFile?: string, askFile?: string): string[] {
  const work = request.role === "work";
  const agent = request.permit !== undefined;
  const shell = hasShell(request, config);
  const tools = agent ? AGENT_TOOLS : `${work ? WORK_TOOLS : READ_TOOLS}${shell ? ",Bash" : ""}`;
  const args = [
    "-p",
    ...(agent ? ["--input-format", "stream-json", "--permission-prompt-tool", "stdio"] : []),
    // Attached pictures sit outside the project, so their folder has to be opened.
    ...(request.images?.length ? ["--add-dir", ...new Set(request.images.map((path) => dirname(path)))] : []),
    "--output-format", "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--model", request.model,
    "--strict-mcp-config",
    "--setting-sources", "project,local",
    "--autocompact", "150000",
    "--max-budget-usd", String(config.limits.usdPerCall),
    "--tools", tools,
    "--disallowedTools", "Read(./.env)", ...SECRETS,
  ];
  // In agent mode nothing is pre-allowed: every ask comes to Kanmuru's policy.
  if (agent) args.push("--permission-mode", "default");
  // Searches are read-only, so Claude would not ask: this makes it, so secrets can be left out.
  if (agent && askFile) args.push("--settings", askFile);
  else if (work) args.push("--permission-mode", "acceptEdits");
  const allowed = shell && !agent ? ["Bash"] : [];
  if ((work || request.role === "plan") && request.mcp !== false && mcpFile) {
    args.push("--mcp-config", mcpFile);
    allowed.push(...Object.keys(config.mcp).map((name) => `mcp__${name}`));
  }
  if (allowed.length) args.push("--allowedTools", ...allowed);
  // Speed and tokens: your plugins, skills, hooks and CLAUDE.md add about 2k tokens and a
  // second of start-up to every call. Safe mode leaves them out, but also MCP servers, so it
  // is used only when this call has none. Otherwise skills alone are left out.
  args.push(args.includes("--mcp-config") ? "--disable-slash-commands" : "--safe-mode");
  // The same system prompt for every folder, so the prompt cache is shared between calls.
  args.push("--exclude-dynamic-system-prompt-sections");
  if (request.effort) args.push("--effort", request.effort);
  if (request.sessionId) args.push("--resume", request.sessionId);
  return args;
}

const tokens = (u: Record<string, any> = {}): Usage => ({
  input: u.input_tokens ?? 0,
  cacheRead: u.cache_read_input_tokens ?? 0,
  cacheWrite: u.cache_creation_input_tokens ?? 0,
  output: u.output_tokens ?? 0,
  costUsd: 0,
});

/** modelUsage counts every call the turn made, side calls included; usage misses some. */
function totalUsage(data: Record<string, any>): Usage {
  const models = Object.values((data.modelUsage ?? {}) as Record<string, Record<string, number>>);
  const usage = models.length
    ? models.reduce<Usage>(
        (sum, m) => addUsage(sum, { input: m.inputTokens ?? 0, cacheRead: m.cacheReadInputTokens ?? 0, cacheWrite: m.cacheCreationInputTokens ?? 0, output: m.outputTokens ?? 0, costUsd: 0 }),
        noUsage(),
      )
    : tokens(data.usage);
  return { ...usage, costUsd: data.total_cost_usd ?? 0 };
}

const TARGETS = ["file_path", "path", "pattern", "command", "url", "query"];

/** Follows the stream: reports what it is doing and keeps the final result line. */
const text = (content: unknown): string =>
  typeof content === "string" ? content : Array.isArray(content) ? content.map((c) => (typeof c?.text === "string" ? c.text : "")).join("") : "";

export function claudeReader(onEvent: (event: AgentEvent) => void = () => {}, onControl?: (request: Record<string, any>) => void) {
  const calls = new Map<string, { name: string; input: Record<string, unknown> }>();
  let rest = "";
  let result = "";
  let done = noUsage();
  let turn = noUsage();
  const read = (line: string) => {
    let data: Record<string, any>;
    try {
      data = JSON.parse(line);
    } catch {
      return;
    }
    if (data.type === "result") result = line;
    else if (data.type === "control_request") onControl?.(data);
    else if (data.type === "assistant") {
      for (const part of data.message?.content ?? []) {
        if (part.type !== "tool_use") continue;
        const target = TARGETS.map((key) => part.input?.[key]).find((v) => typeof v === "string");
        onEvent({ kind: "tool", text: target ? `${part.name} ${target}` : part.name });
        const input = (part.input ?? {}) as Record<string, unknown>;
        calls.set(part.id, { name: part.name, input });
        onEvent({ kind: "call", id: String(part.id), name: part.name, input, status: "running" });
      }
    } else if (data.type === "user") {
      for (const part of Array.isArray(data.message?.content) ? data.message.content : []) {
        if (part.type !== "tool_result") continue;
        const call = calls.get(part.tool_use_id);
        if (!call) continue;
        onEvent({ kind: "call", id: String(part.tool_use_id), name: call.name, input: call.input, status: part.is_error ? "error" : "ok", output: text(part.content).slice(0, 20_000) });
      }
    } else if (data.type === "stream_event") {
      const event = data.event ?? {};
      if (event.delta?.type === "text_delta") onEvent({ kind: "say", text: event.delta.text });
      else if (event.delta?.type === "thinking_delta") onEvent({ kind: "think", text: event.delta.thinking ?? "" });
      else if (event.type === "message_start") {
        done = addUsage(done, turn);
        turn = tokens(event.message?.usage);
        onEvent({ kind: "usage", usage: addUsage(done, turn) });
      } else if (event.type === "message_delta" && event.usage) {
        turn = { ...turn, output: event.usage.output_tokens ?? turn.output };
        onEvent({ kind: "usage", usage: addUsage(done, turn) });
      }
    }
  };
  return {
    push(chunk: string) {
      const lines = (rest + chunk).split("\n");
      rest = lines.pop()!;
      lines.forEach(read);
    },
    /** The result line once the turn is over. */
    peek: () => result,
    /** The result line, and what was counted so far for a call that never finished. */
    end() {
      if (rest) read(rest);
      rest = "";
      return { result, counted: addUsage(done, turn) };
    },
  };
}

export function parseClaude(stdout: string, stderr: string): AgentResult {
  let data: Record<string, any>;
  try {
    data = JSON.parse(stdout.slice(stdout.indexOf("{")));
  } catch {
    return { ok: false, text: "", usage: noUsage(), error: `Claude gave no result: ${(stderr || stdout).slice(-500)}` };
  }
  const failed = data.is_error === true;
  return {
    ok: !failed,
    text: String(data.result ?? ""),
    sessionId: data.session_id,
    usage: totalUsage(data),
    error: failed ? String(data.result ?? data.subtype ?? "Claude failed") : undefined,
  };
}

/** Claude Code's --mcp-config file, holding only the servers the user added. */
function writeMcpFile(dir: string, config: Config): string | undefined {
  const names = Object.keys(config.mcp);
  if (names.length === 0) return undefined;
  const mcpServers = Object.fromEntries(
    names.map((name) => {
      const server = config.mcp[name];
      return [
        name,
        "url" in server
          ? { type: "http", url: server.url, headers: server.headers }
          : { type: "stdio", command: server.command[0], args: server.command.slice(1), env: server.env },
      ];
    }),
  );
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "claude-mcp.json");
  writeFileSync(path, JSON.stringify({ mcpServers }, null, 2));
  return path;
}

/** Answers one of Claude's questions: can_use_tool goes to the permit; anything else is refused. */
export async function answerControl(data: Record<string, any>, permit: NonNullable<AgentRequest["permit"]>, io: { send: (line: string) => void; wait: (on: boolean) => void }): Promise<void> {
  const request = data.request ?? {};
  const reply = (response: object) => io.send(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: data.request_id, response } }));
  if (request.subtype !== "can_use_tool") return reply({});
  const input = (request.input ?? {}) as Record<string, unknown>;
  io.wait(true);
  let verdict: { allow: boolean; reason?: string; input?: Record<string, unknown> };
  try {
    verdict = await permit(String(request.tool_name), input);
  } catch {
    verdict = { allow: false, reason: "Kanmuru could not ask." };
  } finally {
    io.wait(false);
  }
  reply(verdict.allow ? { behavior: "allow", updatedInput: verdict.input ?? input } : { behavior: "deny", message: verdict.reason ?? "The user said no. Do not try it another way; say what you could not do." });
}

/** Settings that make Claude ask about every search. */
function writeAskFile(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "claude-ask.json");
  writeFileSync(path, JSON.stringify({ permissions: { ask: ["Grep"] } }));
  return path;
}

/**
 * Agent mode keeps Claude running between your messages: the next one goes straight to the
 * same process, with no start-up and no reloading of the conversation.
 */
interface Live {
  /** The arguments it was started with, less --resume: a call may reuse it only if they match. */
  sig: string;
  send: (line: string) => void;
  wait: (on: boolean) => void;
  kill: () => void;
  ended: boolean;
  turn?: Turn;
}
interface Turn {
  reader: ReturnType<typeof claudeReader>;
  finish: (outcome: { error?: string }) => void;
}
const lives = new Map<string, Live>();
const MAX_LIVE = 4;
process.once("exit", () => {
  for (const live of lives.values()) live.kill();
});

function startLive(args: string[], cwd: string, sig: string): Live {
  const stopper = new AbortController();
  let io: Parameters<NonNullable<ProcOptions["talk"]>>[0] | undefined;
  const live: Live = {
    sig,
    send: (line) => io?.send(line),
    wait: (on) => io?.wait(on),
    kill: () => stopper.abort(),
    ended: false,
  };
  void runProcess("claude", args, {
    cwd,
    // Its life is the conversation's: each turn keeps its own clock.
    timeoutMs: 12 * 3_600_000,
    signal: stopper.signal,
    env: noPushEnv(),
    talk: (given) => {
      io = given;
      given.send(JSON.stringify({ type: "control_request", request_id: "init", request: { subtype: "initialize" } }));
    },
    onData: (chunk) => {
      const turn = live.turn;
      if (!turn) return;
      turn.reader.push(chunk);
      if (turn.reader.peek()) turn.finish({});
    },
  }).then((done) => {
    live.ended = true;
    for (const [key, value] of lives) if (value === live) lives.delete(key);
    live.turn?.finish({ error: done.aborted ? "Claude was stopped." : `Claude ended: ${done.stderr.slice(-300) || `exit ${done.code}`}` });
  });
  return live;
}

/** One message to a live Claude, started fresh or picked up from the last turn. */
async function liveTurn(request: AgentRequest, args: string[], prompt: string): Promise<AgentResult> {
  const sig = JSON.stringify([request.cwd, args.filter((arg, i) => arg !== "--resume" && args[i - 1] !== "--resume")]);
  let live = request.sessionId ? lives.get(request.sessionId) : undefined;
  if (!live || live.ended || live.turn || live.sig !== sig) {
    live = startLive(args, request.cwd, sig);
  }
  const used = live;
  return new Promise<AgentResult>((resolve) => {
    let idle: NodeJS.Timeout | undefined;
    let waiting = false;
    const quiet = () => {
      clearTimeout(idle);
      if (request.idleMs && !waiting) idle = setTimeout(() => end(`Claude went quiet for ${Math.round(request.idleMs! / 60_000)} minutes.`, true), request.idleMs);
    };
    const timer = setTimeout(() => end("Claude timed out.", true), request.timeoutMs);
    const stop = () => end("Claude was stopped.", true);
    request.signal?.addEventListener("abort", stop, { once: true });
    const io = {
      send: used.send,
      wait: (on: boolean) => {
        waiting = on;
        quiet();
      },
    };
    const reader = claudeReader((event) => {
      quiet();
      request.onEvent?.(event);
    }, request.permit && ((data) => void answerControl(data, request.permit!, io)));
    let over = false;
    function end(error: string | undefined, kill = false) {
      if (over) return;
      over = true;
      clearTimeout(idle);
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", stop);
      used.turn = undefined;
      const { result, counted } = reader.end();
      if (kill) used.kill();
      if (error || !result) return resolve({ ok: false, text: "", usage: counted, error: error ?? "Claude gave no result.", hung: true });
      const parsed = parseClaude(result, "");
      if (parsed.sessionId && !used.ended) {
        for (const [key, value] of lives) if (value === used) lives.delete(key);
        lives.set(parsed.sessionId, used);
        // Only the newest few stay running.
        while (lives.size > MAX_LIVE) {
          const [oldest, value] = lives.entries().next().value!;
          lives.delete(oldest);
          value.kill();
        }
      }
      resolve(parsed);
    }
    used.turn = { reader, finish: (outcome) => end(outcome.error) };
    if (request.signal?.aborted) return stop();
    quiet();
    used.send(JSON.stringify({ type: "user", message: { role: "user", content: prompt } }));
  });
}

export function claudeAdapter(config: Config, runDir: string): Adapter {
  const mcpFile = writeMcpFile(runDir, config);
  const askFile = writeAskFile(runDir);
  return {
    agent: true,
    async run(request) {
      const send = async (asked: AgentRequest): Promise<AgentResult> => {
        const prompt = asked.images?.length ? `${asked.prompt}\n\nThe user attached these pictures. Open them with Read before you answer:\n${asked.images.join("\n")}` : asked.prompt;
        if (asked.permit) return liveTurn(asked, claudeArgs(asked, config, mcpFile, askFile), prompt);
        let io: Parameters<NonNullable<ProcOptions["talk"]>>[0] | undefined;
        const reader = claudeReader(asked.onEvent, asked.permit && ((data) => void answerControl(data, asked.permit!, io!)));
        const talk: ProcOptions["talk"] = asked.permit
          ? (given) => {
              io = given;
              given.send(JSON.stringify({ type: "control_request", request_id: "init", request: { subtype: "initialize" } }));
              given.send(JSON.stringify({ type: "user", message: { role: "user", content: prompt } }));
            }
          : undefined;
        const onData = (chunk: string) => {
          reader.push(chunk);
          // The turn is over: closing stdin lets Claude exit.
          if (io && /"type":"result"/.test(chunk)) io.end();
        };
        const result = await runProcess("claude", claudeArgs(asked, config, mcpFile, askFile), {
          cwd: asked.cwd,
          input: prompt,
          talk,
          timeoutMs: asked.timeoutMs,
          idleMs: asked.idleMs,
          signal: asked.signal,
          onData,
          env: noPushEnv(),
        });
        const { result: last, counted } = reader.end();
        // Cut off before the end: what it had used still counts.
        const cut = (error: string) => ({ ok: false, text: "", usage: counted, error, hung: true });
        if (result.aborted) return cut("Claude was stopped.");
        if (result.hung) return cut(`Claude went quiet for ${Math.round(asked.idleMs! / 60_000)} minutes.`);
        if (result.timedOut) return cut("Claude timed out.");
        return parseClaude(last || result.stdout, result.stderr);
      };
      const first: AgentResult = await send(request);
      // Not every model has every level. The work matters more than the setting.
      if (first.ok || !request.effort || !/effort/i.test(first.error ?? "")) return first;
      const again: AgentResult = await send({ ...request, effort: undefined });
      return { ...again, note: `${request.model} has no "${request.effort}" effort level, so it ran at its default` };
    },
  };
}
