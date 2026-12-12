import { spawn, spawnSync, type ChildProcess } from "node:child_process";

export interface ProcResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface ProcOptions {
  cwd: string;
  timeoutMs: number;
  input?: string;
  env?: NodeJS.ProcessEnv;
  /** Only for commands the user wrote themselves (test, setup). */
  shell?: boolean;
}

const MAX_OUTPUT = 20_000_000;
const live = new Set<ChildProcess>();

function killTree(child: ChildProcess): void {
  if (child.pid === undefined) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  }
}

export function killAll(): void {
  for (const child of live) killTree(child);
}

export function runProcess(command: string, args: string[], options: ProcOptions): Promise<ProcResult> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      // Some tools (OpenCode) take their folder from PWD, not the real one.
      env: { ...(options.env ?? process.env), PWD: options.cwd },
      shell: options.shell ?? false,
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    live.add(child);
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, options.timeoutMs);
    child.stdout?.setEncoding("utf8").on("data", (d: string) => {
      if (stdout.length < MAX_OUTPUT) stdout += d;
    });
    child.stderr?.setEncoding("utf8").on("data", (d: string) => {
      if (stderr.length < MAX_OUTPUT) stderr += d;
    });
    const done = (code: number | null) => {
      clearTimeout(timer);
      live.delete(child);
      resolve({ code, stdout, stderr, timedOut });
    };
    child.on("error", (error) => {
      stderr += error.message;
      done(null);
    });
    child.on("close", done);
    child.stdin?.on("error", () => {});
    child.stdin?.end(options.input ?? "");
  });
}
