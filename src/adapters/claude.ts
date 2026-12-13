import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../config.ts";
import { noPushEnv } from "../git.ts";
import { runProcess } from "../proc.ts";
import { noUsage, type Adapter, type AgentRequest, type AgentResult } from "../types.ts";

const READ_TOOLS = "Read,Grep,Glob";
/** No shell: workers cannot push, delete or run anything. */
const WORK_TOOLS = "Read,Edit,Write,Grep,Glob";

export function claudeArgs(request: AgentRequest, config: Config, mcpFile?: string): string[] {
  const work = request.role === "work";
  const args = [
    "-p",
    "--output-format", "json",
    "--model", request.model,
    "--strict-mcp-config",
    "--setting-sources", "project,local",
    "--autocompact", "150000",
    "--max-budget-usd", String(config.limits.usdPerCall),
    "--tools", work ? WORK_TOOLS : READ_TOOLS,
    "--disallowedTools", "Read(./.env)", "Read(./**/.env)", "Read(./**/.env.local)",
  ];
  if (work) args.push("--permission-mode", "acceptEdits");
  if (work && mcpFile) {
    args.push("--mcp-config", mcpFile);
    args.push("--allowedTools", ...Object.keys(config.mcp).map((name) => `mcp__${name}`));
  }
  if (request.effort) args.push("--effort", request.effort);
  if (request.sessionId) args.push("--resume", request.sessionId);
  return args;
}

export function parseClaude(stdout: string, stderr: string): AgentResult {
  let data: Record<string, any>;
  try {
    data = JSON.parse(stdout.slice(stdout.indexOf("{")));
  } catch {
    return { ok: false, text: "", usage: noUsage(), error: `Claude gave no result: ${(stderr || stdout).slice(-500)}` };
  }
  const usage = data.usage ?? {};
  const failed = data.is_error === true;
  return {
    ok: !failed,
    text: String(data.result ?? ""),
    sessionId: data.session_id,
    usage: {
      input: usage.input_tokens ?? 0,
      cacheRead: usage.cache_read_input_tokens ?? 0,
      cacheWrite: usage.cache_creation_input_tokens ?? 0,
      output: usage.output_tokens ?? 0,
      costUsd: data.total_cost_usd ?? 0,
    },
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
      const send = async (asked: AgentRequest) => {
        const result = await runProcess("claude", claudeArgs(asked, config, mcpFile), {
          cwd: asked.cwd,
          input: asked.prompt,
          timeoutMs: asked.timeoutMs,
          env: noPushEnv(),
        });
        if (result.timedOut) return { ok: false, text: "", usage: noUsage(), error: "Claude timed out." };
        return parseClaude(result.stdout, result.stderr);
      };
      const first: AgentResult = await send(request);
      // Not every model has every level. The work matters more than the setting.
      if (first.ok || !request.effort || !/effort/i.test(first.error ?? "")) return first;
      const again: AgentResult = await send({ ...request, effort: undefined });
      return { ...again, note: `${request.model} has no "${request.effort}" effort level, so it ran at its default` };
    },
  };
}
