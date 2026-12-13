import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { home, readJson, editGlobalConfig, redact, type Config } from "../config.ts";
import { noPushEnv } from "../git.ts";
import { mcpMissing } from "../prompts.ts";
import { runProcess } from "../proc.ts";
import { addUsage, noUsage, WRONG_FOLDER, type Adapter, type AgentEvent, type AgentRequest, type AgentResult, type Usage } from "../types.ts";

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
      // codemode off: tools are offered directly. Its "execute" tool can also make web requests.
      "url" in server
        ? {
            type: "remote",
            url: server.url,
            headers: {
              ...server.headers,
              ...(server.token ? { Authorization: `Bearer ${server.token}` } : {}),
            },
            codemode: false,
          }
        : { type: "local", command: server.command, environment: server.env, codemode: false },
    ]),
  );
  const shell = config.shell === "allow" || config.shell === "dangerous" ? [rule("shell", "allow")] : [];
  const edits = [...read, rule("edit", "allow")];
  return {
    $schema: "https://opencode.ai/config.json",
    agents: {
      kanmuru: { mode: "primary", description: "Kanmuru worker.", permissions: [...edits, ...shell, ...mcpRules] },
      "kanmuru-noshell": { mode: "primary", description: "Kanmuru worker.", permissions: [...edits, ...mcpRules] },
      "kanmuru-safe": { mode: "primary", description: "Kanmuru worker.", permissions: edits },
      "kanmuru-lead": { mode: "primary", description: "Kanmuru lead.", permissions: [...read, ...shell, ...mcpRules] },
      "kanmuru-plan": { mode: "primary", description: "Kanmuru lead.", permissions: [...read, ...mcpRules] },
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

/** Reports what a running OpenCode call is doing, from the same event lines. */
export function opencodeReader(onEvent: (event: AgentEvent) => void = () => {}) {
  let rest = "";
  let used = noUsage();
  return (chunk: string) => {
    const lines = (rest + chunk).split("\n");
    rest = lines.pop()!;
    for (const line of lines) {
      let data: Record<string, any>;
      try {
        data = JSON.parse(line);
      } catch {
        continue;
      }
      const part = data.part ?? {};
      if (data.type === "text" && part.text) onEvent({ kind: "say", text: `${part.text}\n` });
      else if (data.type === "reasoning" && part.text) onEvent({ kind: "think", text: `${part.text}\n` });
      else if (part.tool) {
        const input = part.state?.input ?? {};
        const target = [input.filePath, input.path, input.pattern, input.command].find((v) => typeof v === "string");
        onEvent({ kind: "tool", text: target ? `${part.tool} ${target}` : String(part.tool) });
      }
      const t = part.tokens;
      if (data.type === "step_finish" && t) {
        used = addUsage(used, { input: t.input ?? 0, output: (t.output ?? 0) + (t.reasoning ?? 0), cacheRead: t.cache?.read ?? 0, cacheWrite: t.cache?.write ?? 0, costUsd: part.cost ?? 0 });
        onEvent({ kind: "usage", usage: used });
      }
    }
  };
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

/** Pure function: extract an MCP access token from plain text.
 *  Only looks for `access_token=...` or a JSON `access_token` field.
 *  No filesystem access – the caller (opencodeLogin) handles the auth file. */
export function parseMcpToken(text: string): string | undefined {
  // First try to find it in the raw output (e.g. "access_token=..." or "?access_token=...")
  const match = text.match(/(?:[?&])?access_token=([^\s&]+)/);
  if (match) return match[1];

  // Try JSON parse of the full output for an access_token field
  try {
    const obj = JSON.parse(text);
    if (obj.access_token) return String(obj.access_token);
  } catch {
    // not JSON, skip
  }
  return undefined;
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

/** Which of those agents a request gets. A shell or MCP server needs the caller's say-so. */
export function agentFor(request: AgentRequest): string {
  const mcp = request.mcp !== false;
  if (request.role === "work") return request.shell ? "kanmuru" : mcp ? "kanmuru-noshell" : "kanmuru-safe";
  if (request.role === "plan") return request.shell ? "kanmuru-lead" : mcp ? "kanmuru-plan" : "kanmuru-read";
  return "kanmuru-read";
}

/** Writes Kanmuru's own OpenCode config and says where to find the program and it. */
function prepare(config: Config) {
  const program = findOpencode(config.opencodePath);
  const configHome = join(home(), "opencode");
  mkdirSync(join(configHome, "opencode"), { recursive: true });
  const written = opencodeConfig(config, config.inheritProviders ? ownProviders() : {});
  writeFileSync(join(configHome, "opencode", "opencode.jsonc"), JSON.stringify(written, null, 2), { mode: 0o600 });
  return { program, env: { ...noPushEnv(), XDG_CONFIG_HOME: configHome } };
}

/** The sign-in page in a line of output, if it is one. */
export function signInPage(line: string): string | undefined {
  return /https?:\/\/\S+[?&]response_type=code\S*/.exec(line)?.[0];
}

/** OpenCode asks you to approve in your browser and then does not open one. */
function openBrowser(url: string): void {
  const [program, ...args] =
    process.platform === "win32"
      ? [join(process.env.SystemRoot ?? "C:\\Windows", "System32", "rundll32.exe"), "url.dll,FileProtocolHandler"]
      : [process.platform === "darwin" ? "open" : "xdg-open"];
  // No shell: the address comes from the server.
  spawn(program, [...args, url], { stdio: "ignore", detached: true }).on("error", () => {}).unref();
}

/** Signs OpenCode's models in to a server. Your browser opens, and you approve it there. */
export async function opencodeLogin(config: Config, name: string, say: (text: string) => void, open = openBrowser): Promise<boolean> {
  const { program, env } = prepare(config);
  const plain = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`, "g");
  let rest = "";
  const result = await runProcess(program, ["mcp", "auth", name, "--standalone"], {
    cwd: home(),
    env,
    timeoutMs: 300_000,
    onData: (chunk) => {
      const lines = (rest + chunk).split("\n");
      rest = lines.pop()!;
      for (const line of lines.map((l) => l.replace(plain, "").trimEnd())) {
        if (!line.trim()) continue;
        say(line);
        const page = signInPage(line);
        if (page) open(page);
      }
    },
  });
  const tail = `${rest}\n${result.stderr}`.replace(plain, "").trim();
  if (tail) say(redact(tail.slice(-800)));

  // Extract the access token from the output or stored auth file
  let token = parseMcpToken(tail);

  // Fall back to reading OpenCode's stored mcp-auth.json, keyed by server name
  if (!token) {
    const dataDir = join(
      process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"),
      "opencode",
    );
    const authPath = join(dataDir, "mcp-auth.json");
    if (existsSync(authPath)) {
      try {
        const auth = parseJsonc(readFileSync(authPath, "utf8"));
        // Auth file is keyed by server name: { "<server>": { access_token: "..." } }
        const serverAuth = auth[name];
        if (serverAuth?.access_token) token = String(serverAuth.access_token);
        else if (serverAuth?.token) token = String(serverAuth.token);
      } catch {
        // ignore
      }
    }
  }

  // Only save the token on a successful login
  const loginSuccess = result.code === 0 && !result.timedOut;
  if (loginSuccess && token) {
    editGlobalConfig((s) => {
      s.mcp[name].token = token;
    });
  }
  return loginSuccess && !!token;
}

interface McpState {
  name: string;
  status: { status: string; error?: string };
}

const settled = (server?: McpState) => server !== undefined && !["pending", "connecting"].includes(server.status.status);

/** What to tell you about the servers that are not there. */
export function mcpProblems(names: string[], states: McpState[]): string[] {
  return names.flatMap((name) => {
    const state = states.find((s) => s.name === name)?.status;
    if (state?.status === "connected" || state?.status === "disabled") return [];
    if (state?.status === "needs_auth") return [`MCP server "${name}" needs a sign-in: /mcp login ${name}`];
    return [`MCP server "${name}" did not connect${state?.error ? ` (${state.error.slice(0, 160)})` : ""}`];
  });
}

/**
 * A private OpenCode server for one call. `run` by itself asks its question before
 * any MCP server has connected, so the model never sees their tools.
 */
async function serve(program: string, env: NodeJS.ProcessEnv, request: AgentRequest, names: string[], waitFor: string[]) {
  // The server refuses anyone without it.
  const password = randomUUID();
  const stopper = new AbortController();
  const serverEnv = { ...env, OPENCODE_PASSWORD: password };
  let heard = "";
  let listening: (url?: string) => void = () => {};
  const address = new Promise<string | undefined>((done) => (listening = done));
  const ended = runProcess(program, ["serve", "--port", "0"], {
    cwd: request.cwd,
    env: serverEnv,
    // Room for the call, one retry and reading the session back.
    timeoutMs: request.timeoutMs * 2 + 120_000,
    signal: request.signal ? AbortSignal.any([stopper.signal, request.signal]) : stopper.signal,
    onData: (chunk) => {
      heard += chunk;
      const found = /listening on (\S+?)\/?\s/.exec(heard);
      if (found) listening(found[1]);
    },
  });
  void ended.then(() => listening(undefined));
  const stop = async () => {
    stopper.abort();
    await ended;
  };
  const patience = setTimeout(() => listening(undefined), 30_000);
  const url = await address;
  clearTimeout(patience);
  if (!url) {
    await stop();
    return undefined;
  }

  const query = `${url}/api/mcp?location%5Bdirectory%5D=${encodeURIComponent(request.cwd)}`;
  const headers = { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` };
  const until = Date.now() + 20_000;
  let states: McpState[] = [];
  while (!request.signal?.aborted) {
    try {
      const reply = await fetch(query, { headers, signal: AbortSignal.timeout(3000) });
      states = ((await reply.json()) as { data?: McpState[] }).data ?? [];
    } catch {
      // It is still starting.
    }
    if (waitFor.every((name) => settled(states.find((s) => s.name === name))) || Date.now() > until) break;
    await delay(250);
  }
  return { url, env: serverEnv, stop, states, late: names.filter((name) => !settled(states.find((s) => s.name === name))) };
}

export function opencodeAdapter(config: Config): Adapter {
  const { program, env } = prepare(config);
  /** Servers that never answered. Later calls do not wait for them again. */
  const stuck = new Set<string>();
  const told = new Set<string>();

  const call = async (request: AgentRequest, server?: { url: string; env: NodeJS.ProcessEnv }): Promise<AgentResult> => {
    // --standalone: the background service would ignore this environment.
    const where = server ? ["--server", server.url] : ["--standalone"];
    const childEnv = server?.env ?? env;
    const send = async (model: string) => {
      const args = ["run", ...where, "--format", "json", "--model", model];
      args.push("--agent", agentFor(request));
      if (request.sessionId) args.push("--session", request.sessionId);
      const result = await runProcess(program, args, {
        cwd: request.cwd,
        input: request.prompt,
        timeoutMs: request.timeoutMs,
        idleMs: request.idleMs,
        signal: request.signal,
        onData: opencodeReader(request.onEvent),
        env: childEnv,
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
      const exported = await runProcess(program, ["session", "export", sessionId, ...where], {
        cwd: request.cwd,
        timeoutMs: 60_000,
        env: childEnv,
      });
      usage = turnUsage(exported.stdout);
      const used = sessionDirectory(exported.stdout);
      if (used && !samePath(used, request.cwd)) elsewhere = used;
    }
    let error = parsed.error;
    if (result.timedOut) error = "OpenCode timed out.";
    if (result.hung) error = `OpenCode went quiet for ${Math.round(request.idleMs! / 60_000)} minutes.`;
    if (result.aborted) error = "OpenCode was stopped.";
    else if (!error && !parsed.text && result.code !== 0) error = (result.stderr || "OpenCode gave no reply.").slice(-500);
    if (elsewhere) error = `${WRONG_FOLDER} ${elsewhere}`;
    return { ok: !error, text: parsed.text, sessionId, usage, error, note, hung: result.timedOut || result.hung || result.aborted };
  };

  return {
    async run(request) {
      const names = Object.keys(config.mcp);
      const wanted = request.mcp !== false && (request.role === "work" || request.role === "plan") && names.length > 0;
      if (!wanted) return call(request);
      const server = await serve(program, env, request, names, names.filter((name) => !stuck.has(name)));
      for (const name of server?.late ?? []) stuck.add(name);
      const problems = server ? mcpProblems(names, server.states) : ["OpenCode's server did not start, so this ran without MCP servers"];
      const fresh = problems.filter((problem) => !told.has(problem));
      for (const problem of fresh) told.add(problem);
      try {
        const result = await call(problems.length ? { ...request, prompt: request.prompt + mcpMissing(problems) } : request, server);
        const note = [result.note, ...fresh].filter(Boolean).join("; ");
        return note ? { ...result, note } : result;
      } finally {
        await server?.stop();
      }
    },
  };
}
