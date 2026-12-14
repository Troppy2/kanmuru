import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { home, type Config } from "../config.ts";
import { noPushEnv } from "../git.ts";
import { runProcess } from "../proc.ts";
import { apiAgent } from "./api.ts";

const API = { name: "Groq", baseUrl: "https://api.groq.com/openai/v1", key: process.env.GROQ_API_KEY, keyHint: "set GROQ_API_KEY (console.groq.com/keys)" };
import { addUsage, noUsage, type Adapter, type AgentEvent, type AgentRequest, type AgentResult, type Usage } from "../types.ts";

/** The real Groq Code CLI program. */
export function findGroq(configured?: string): string {
  if (configured) return configured;
  if (process.platform !== "win32") return "groq";
  for (const dir of (process.env.PATH ?? "").split(";").filter((d) => isAbsolute(d))) {
    for (const candidate of [join(dir, "groq.exe"), join(dir, "groq.cmd"), join(dir, "groq.ps1")]) {
      if (existsSync(candidate)) return candidate;
    }
  }
  throw new Error("Groq Code CLI was not found. Install it, or set groqPath in ~/.kanmuru/config.json.");
}

/** Rough token estimate: ~4 chars per token. */
function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

export function groqAdapter(config: Config): Adapter {
  let found: string | undefined;
  const program_ = () => (found ??= findGroq(config.groqPath));

  const call = async (request: AgentRequest): Promise<AgentResult> => {
    const started = Date.now();
    const abort = new AbortController();
    request.signal?.addEventListener("abort", () => abort.abort(), { once: true });

    const seat = (request as any).feed?.start?.({
      key: (request as any).key ?? "groq",
      role: request.role,
      model: request.model,
      title: (request as any).title ?? request.model,
    }, () => {});

    let result: AgentResult;
    try {
      const child = spawn(program_(), [request.prompt, "--temperature", "0.7", "--system", "You are a helpful coding assistant. Be concise and direct."], {
        cwd: request.cwd,
        env: { ...noPushEnv(), PWD: request.cwd },
        signal: abort.signal,
      });

      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (d: Buffer) => { stdout += d.toString(); });
      child.stderr?.on("data", (d: Buffer) => { stderr += d.toString(); });

      await new Promise<void>((resolve, reject) => {
        child.on("close", (code) => {
          if (abort.aborted) return;
          if (code === 0) resolve();
          else reject(new Error(`Groq exited with code ${code}: ${stderr.slice(-500)}`));
        });
        child.on("error", reject);
      });

      result = { ok: true, text: stdout.trim(), usage: {
        input: estimateTokens(request.prompt),
        output: estimateTokens(stdout),
        cacheRead: 0,
        cacheWrite: 0,
        costUsd: 0,
      }, sessionId: undefined, error: undefined, hung: false, aborted: abort.aborted };

    } catch (error) {
      result = { ok: false, text: "", usage: noUsage(), error: (error as Error).message, hung: false, aborted: abort.aborted };
    }

    return { ...result, seconds: Math.round((Date.now() - started) / 1000) };
  };

  return {
    agent: true,
    async run(request) {
      // Real tools: Kanmuru runs them, over the API. No CLI needed.
      if (request.permit) return apiAgent(API, request);
      return call(request);
    },
  };
}
