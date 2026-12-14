import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { home, type Config } from "../config.ts";
import { noPushEnv } from "../git.ts";
import { runProcess } from "../proc.ts";
import { apiAgent } from "./api.ts";

const API = { name: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", key: process.env.OPENROUTER_API_KEY, keyHint: "set OPENROUTER_API_KEY (openrouter.ai/keys)" };
import { addUsage, noUsage, type Adapter, type AgentEvent, type AgentRequest, type AgentResult, type Usage } from "../types.ts";

/** The real OpenRouter CLI program. */
export function findOpenRouter(configured?: string): string {
  if (configured) return configured;
  if (process.platform !== "win32") return "openrouter";
  for (const dir of (process.env.PATH ?? "").split(";").filter((d) => isAbsolute(d))) {
    for (const candidate of [join(dir, "openrouter.exe"), join(dir, "openrouter.cmd"), join(dir, "openrouter.ps1"), join(dir, "or.exe"), join(dir, "or.cmd"), join(dir, "or.ps1")]) {
      if (existsSync(candidate)) return candidate;
    }
  }
  throw new Error("OpenRouter CLI was not found. Install it, or set openrouterPath in ~/.kanmuru/config.json.");
}

/** Rough token estimate: ~4 chars per token. */
function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

export function openRouterAdapter(config: Config): Adapter {
  let found: string | undefined;
  const program_ = () => (found ??= findOpenRouter(config.openrouterPath));

  const call = async (request: AgentRequest): Promise<AgentResult> => {
    const started = Date.now();
    const abort = new AbortController();
    request.signal?.addEventListener("abort", () => abort.abort(), { once: true });

    // Build model flag - OpenRouter uses -m for model selection
    const modelArgs = request.model.includes("/") ? ["-m", request.model] : [];

    let result: AgentResult;
    try {
      const child = spawn(program_(), ["chat", request.prompt, ...modelArgs, "--no-stream"], {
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
          else reject(new Error(`OpenRouter exited with code ${code}: ${stderr.slice(-500)}`));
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

/** Signs OpenRouter CLI in to OpenRouter. Your browser opens, and you approve it there. */
export async function openRouterLogin(config: Config, name: string, say: (text: string) => void, open = openBrowser): Promise<boolean> {
  const program = findOpenRouter(config.openrouterPath);
  const result = await runProcess(program, ["login", name], {
    cwd: home(),
    env: { ...noPushEnv() },
    timeoutMs: 300_000,
  });
  if (result.stdout) say(result.stdout.trim());
  return result.code === 0;
}

function openBrowser(url: string): void {
  const [program, ...args] =
    process.platform === "win32"
      ? [join(process.env.SystemRoot ?? "C:\\Windows", "System32", "rundll32.exe"), "url.dll,FileProtocolHandler"]
      : [process.platform === "darwin" ? "open" : "xdg-open"];
  spawn(program, [...args, url], { stdio: "ignore", detached: true }).on("error", () => {}).unref();
}
