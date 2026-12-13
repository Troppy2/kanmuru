import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../config.ts";
import { noPushEnv } from "../git.ts";
import { runProcess } from "../proc.ts";
import { addUsage, noUsage, type Adapter, type AgentEvent, type AgentRequest, type AgentResult, type Usage } from "../types.ts";

const READ_TOOLS = "Read,Grep,Glob";
/** No shell: workers cannot push, delete or run anything. */
const WORK_TOOLS = "Read,Edit,Write,Grep,Glob";

/** A real shell, when you allow it and the caller put this model in a copy. */
export const hasShell = (request: AgentRequest, config: Config) => (config.shell === "allow" || config.shell === "dangerous") && request.shell === true;

export function claudeArgs(request: AgentRequest, config: Config, mcpFile?: string): string[] {
  const work = request.role === "work";
  const shell = hasShell(request, config);
  const tools = `${work ? WORK_TOOLS : READ_TOOLS}${shell ? ",Bash" : ""}`;
  const args = [
    "-p",
    "--output-format", "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--model", request.model,
    "--strict-mcp-config",
    "--setting-sources", "project,local",
    "--autocompact", "150000",
    "--max-budget-usd", String(config.limits.usdPerCall),
    "--tools", tools,
    "--disallowedTools", "Read(./.env)", "Read(./**/.env)", "Read(./**/.env.local)",
  ];
  if (work) args.push("--permission-mode", "acceptEdits");
  const allowed = shell ? ["Bash"] : [];
  if ((work || request.role === "plan") && request.mcp !== false && mcpFile) {
    args.push("--mcp-config", mcpFile);
    allowed.push(...Object.keys(config.mcp).map((name) => `mcp__${name}`));
  }
  if (allowed.length) args.push("--allowedTools", ...allowed);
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
export function claudeReader(onEvent: (event: AgentEvent) => void = () => {}) {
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
    else if (data.type === "assistant") {
      for (const part of data.message?.content ?? []) {
        if (part.type !== "tool_use") continue;
        const target = TARGETS.map((key) => part.input?.[key]).find((v) => typeof v === "string");
        onEvent({ kind: "tool", text: target ? `${part.name} ${target}` : part.name });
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

export function claudeAdapter(config: Config, runDir: string): Adapter {
  const mcpFile = writeMcpFile(runDir, config);
  return {
    async run(request) {
      const send = async (asked: AgentRequest): Promise<AgentResult> => {
        const reader = claudeReader(asked.onEvent);
        const result = await runProcess("claude", claudeArgs(asked, config, mcpFile), {
          cwd: asked.cwd,
          input: asked.prompt,
          timeoutMs: asked.timeoutMs,
          idleMs: asked.idleMs,
          signal: asked.signal,
          onData: reader.push,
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
