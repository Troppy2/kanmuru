import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { home, readJson, type Config } from "../config.ts";
import { noPushEnv } from "../git.ts";
import { runProcess } from "../proc.ts";
import { noUsage, WRONG_FOLDER, type Adapter, type AgentResult, type Usage } from "../types.ts";

/** The real program. The npm ".cmd" wrapper would need a shell, so skip it. */
export function findOpencode(configured?: string): string {
  if (configured) return configured;
  if (process.platform !== "win32") return "opencode";
  // Relative entries would look inside the project.
  for (const dir of (process.env.PATH ?? "").split(delimiter).filter((d) => isAbsolute(d))) {
    for (const candidate of [join(dir, "opencode.exe"), join(dir, "node_modules/@opencode/cli/bin/opencode.exe")]) {
      if (existsSync(candidate)) return candidate;
    }
  }
  throw new Error("OpenCode was not found. Install it, or set opencodePath in ~/.kanmuru/config.json.");
}

/** JSON with comments and trailing commas, which OpenCode's config allows. */
export function parseJsonc(source: string): Record<string, any> {
  const noComments = source.replace(/("(?:\\.|[^"\\])*")|\/\/.*|\/\*[\s\S]*?\*\//g, (_, text) => text ?? "");
  return JSON.parse(noComments.replace(/("(?:\\.|[^"\\])*")|,(?=\s*[}\]])/g, (_, text) => text ?? ""));
}

function ownProviders(): Record<string, unknown> {
  const dir = join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "opencode");
  for (const name of ["opencode.jsonc", "opencode.json"]) {
    const path = join(dir, name);
    if (!existsSync(path)) continue;
    const config = name.endsWith("c") ? parseJsonc(readFileSync(path, "utf8")) : readJson(path);
    return (config.provider ?? config.providers ?? {}) as Record<string, unknown>;
  }
  return {};
}

const rule = (action: string, effect: "allow" | "deny", resource = "*") => ({ action, resource, effect });

/** Workers get this config instead of yours: your MCP servers and plugins stay out. */
export function opencodeConfig(config: Config, inherited: Record<string, unknown> = {}) {
  const read = [
    rule("*", "deny"),
    rule("read", "allow"),
    rule("read", "deny", "*.env"),
    rule("read", "deny", "*.env.*"),
    rule("glob", "allow"),
    rule("grep", "allow"),
  ];
  const mcpRules = Object.keys(config.mcp).map((name) => rule(`${name}_*`, "allow"));
  const servers = Object.fromEntries(
    Object.entries(config.mcp).map(([name, server]) => [
      name,
      "url" in server
        ? { type: "remote", url: server.url, headers: server.headers }
        : { type: "local", command: server.command, environment: server.env },
    ]),
  );
  return {
    $schema: "https://opencode.ai/config.json",
    agents: {
      kanmuru: { mode: "primary", description: "Kanmuru worker.", permissions: [...read, rule("edit", "allow"), ...mcpRules] },
      "kanmuru-read": { mode: "primary", description: "Kanmuru reader.", permissions: read },
    },
    // OpenCode's management tools (remove a worktree, move a session) count as
    // "edit", so no permission rule can separate them. Unload the plugin.
    plugins: ["-opencode.tools", "-opencode.tool.skill"],
    provider: { ...inherited, ...config.providers },
    mcp: { servers },
  };
}

export function parseEvents(stdout: string): { text: string; sessionId?: string; error?: string } {
  const texts: string[] = [];
  let sessionId: string | undefined;
  let error: string | undefined;
  for (const line of stdout.split("\n")) {
    let event: Record<string, any>;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    sessionId ??= event.sessionID;
    if (event.type === "text" && event.part?.text) texts.push(event.part.text);
    if (event.type === "error") error = event.error?.message ?? "OpenCode failed";
  }
  return { text: texts.join("\n"), sessionId, error };
}

/** A variant you typed into the model's name wins over the role's effort. */
export const withVariant = (model: string, effort?: string) => (effort && !model.includes("#") ? `${model}#${effort}` : model);

export function sessionDirectory(exported: string): string | undefined {
  try {
    return JSON.parse(exported.slice(exported.indexOf("{"))).info?.location?.directory;
  } catch {
    return undefined;
  }
}

export function samePath(a: string, b: string): boolean {
  const clean = (path: string) => {
    const real = existsSync(path) ? realpathSync.native(path) : resolve(path);
    return process.platform === "win32" ? real.toLowerCase() : real;
  };
  return clean(a) === clean(b);
}

/** Token counts for the newest turn of an exported session. */
export function turnUsage(exported: string): Usage {
  const usage = noUsage();
  let data: Record<string, any>;
  try {
    data = JSON.parse(exported.slice(exported.indexOf("{")));
  } catch {
    return usage;
  }
  const messages: any[] = data.messages ?? [];
  const lastAsk = messages.map((m) => m.type).lastIndexOf("user");
  for (const message of messages.slice(lastAsk + 1)) {
    const tokens = message.tokens;
    if (!tokens) continue;
    usage.input += tokens.input ?? 0;
    usage.output += (tokens.output ?? 0) + (tokens.reasoning ?? 0);
    usage.cacheRead += tokens.cache?.read ?? 0;
    usage.cacheWrite += tokens.cache?.write ?? 0;
    usage.costUsd += message.cost ?? 0;
  }
  return usage;
}

export function opencodeAdapter(config: Config): Adapter {
  const program = findOpencode(config.opencodePath);
  const configHome = join(home(), "opencode");
  mkdirSync(join(configHome, "opencode"), { recursive: true });
  const written = opencodeConfig(config, config.inheritProviders ? ownProviders() : {});
  writeFileSync(join(configHome, "opencode", "opencode.jsonc"), JSON.stringify(written, null, 2), { mode: 0o600 });
  const env = { ...noPushEnv(), XDG_CONFIG_HOME: configHome };

  return {
    async run(request): Promise<AgentResult> {
      // --standalone: the background service would ignore this environment.
      const send = async (model: string) => {
        const args = ["run", "--standalone", "--format", "json", "--model", model];
        args.push("--agent", request.role === "work" ? "kanmuru" : "kanmuru-read");
        if (request.sessionId) args.push("--session", request.sessionId);
        const result = await runProcess(program, args, {
          cwd: request.cwd,
          input: request.prompt,
          timeoutMs: request.timeoutMs,
          env,
        });
        return { result, parsed: parseEvents(result.stdout) };
      };
      // OpenCode calls an effort level a variant: provider/model#high.
      const asked = withVariant(request.model, request.effort);
      let { result, parsed } = await send(asked);
      let note: string | undefined;
      if (asked !== request.model && /Variant unavailable/i.test(parsed.error ?? "")) {
        note = `${request.model} has no "${request.effort}" effort level, so it ran at its default`;
        ({ result, parsed } = await send(request.model));
      }
      const sessionId = parsed.sessionId ?? request.sessionId;
      let usage = noUsage();
      let elsewhere: string | undefined;
      if (sessionId) {
        const exported = await runProcess(program, ["session", "export", sessionId, "--standalone"], {
          cwd: request.cwd,
          timeoutMs: 60_000,
          env,
        });
        usage = turnUsage(exported.stdout);
        const used = sessionDirectory(exported.stdout);
        if (used && !samePath(used, request.cwd)) elsewhere = used;
      }
      let error = parsed.error;
      if (result.timedOut) error = "OpenCode timed out.";
      else if (!error && !parsed.text && result.code !== 0) error = (result.stderr || "OpenCode gave no reply.").slice(-500);
      if (elsewhere) error = `${WRONG_FOLDER} ${elsewhere}`;
      return { ok: !error, text: parsed.text, sessionId, usage, error, note };
    },
  };
}
