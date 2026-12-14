import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join } from "node:path";

/**
 * Where a program lives, from the absolute folders on PATH. Windows otherwise looks in
 * the working folder first, so a project could bring its own git.exe.
 */
export function onPath(name: string, path = process.env.PATH ?? ""): string | undefined {
  const file = process.platform === "win32" && !/\.exe$/i.test(name) ? `${name}.exe` : name;
  return path
    .split(delimiter)
    .map((dir) => dir.replace(/^"(.*)"$/, "$1"))
    .filter((dir) => isAbsolute(dir))
    .map((dir) => join(dir, file))
    .find((full) => existsSync(full));
}

/**
 * cmd.exe reads its arguments a second time, so an "&" in a prompt would start a
 * command. npm's wrappers only start a script with node, so do that directly.
 * Anything else runs through cmd only when no argument can be misread.
 */
export function fromCmd(program: string, args: string[]): { program: string; args: string[] } | undefined {
  const script = /"%(?:~dp0|dp0%)\\?([^"\r\n]+\.[cm]?js)"\s+%\*/i.exec(existsSync(program) ? readFileSync(program, "utf8") : "")?.[1];
  if (script) return { program: process.execPath, args: [join(dirname(program), script), ...args] };
  if (args.some((arg) => /["&|<>^%!\r\n]/.test(arg))) return undefined;
  return { program: "cmd", args: ["/d", "/c", program, ...args] };
}

export interface ProcResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** It was killed for saying nothing for too long. */
  hung?: boolean;
  /** It was killed because you asked. */
  aborted?: boolean;
}

export interface ProcOptions {
  cwd: string;
  timeoutMs: number;
  /** Kill it after this long with no output at all. */
  idleMs?: number;
  signal?: AbortSignal;
  onData?: (chunk: string) => void;
  input?: string;
  /** Keeps stdin open for a conversation. `wait` pauses the idle timer while a person answers. */
  talk?: (io: { send: (line: string) => void; end: () => void; wait: (waiting: boolean) => void }) => void;
  env?: NodeJS.ProcessEnv;
  /** Only for commands the user wrote themselves (test, setup). */
  shell?: boolean;
}

const MAX_OUTPUT = 20_000_000;
const live = new Set<ChildProcess>();

function killTree(child: ChildProcess): void {
  if (child.pid === undefined) return;
  if (process.platform === "win32") {
    const taskkill = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
    spawnSync(taskkill, ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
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
    if (options.signal?.aborted) return resolve({ code: null, stdout: "", stderr: "", timedOut: false, aborted: true });
    let program = command;
    let processArgs = args;
    if (process.platform === "win32" && !options.shell && !/[\\/]/.test(command)) {
      const found = onPath(command);
      if (!found) return resolve({ code: null, stdout: "", stderr: `${command} was not found on PATH`, timedOut: false });
      program = found;
    }
    // Windows cannot start a script by itself.
    if (process.platform === "win32" && program.endsWith(".ps1")) {
      processArgs = ["-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", program, ...args];
      program = "powershell";
    }
    if (process.platform === "win32" && /\.(cmd|bat)$/i.test(program)) {
      const safe = fromCmd(program, args);
      if (!safe) return resolve({ code: null, stdout: "", stderr: `Refused: ${program} would let an argument run as a command.`, timedOut: false });
      ({ program, args: processArgs } = safe);
    }
    const child = spawn(program, processArgs, {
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
    let hung = false;
    let aborted = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, options.timeoutMs);
    let idle: NodeJS.Timeout | undefined;
    let waiting = false;
    const heard = () => {
      if (!options.idleMs || waiting) return;
      clearTimeout(idle);
      idle = setTimeout(() => {
        hung = true;
        killTree(child);
      }, options.idleMs);
    };
    heard();
    const stop = () => {
      aborted = true;
      killTree(child);
    };
    options.signal?.addEventListener("abort", stop, { once: true });
    child.stdout?.setEncoding("utf8").on("data", (d: string) => {
      heard();
      if (stdout.length < MAX_OUTPUT) stdout += d;
      options.onData?.(d);
    });
    child.stderr?.setEncoding("utf8").on("data", (d: string) => {
      heard();
      if (stderr.length < MAX_OUTPUT) stderr += d;
    });
    const done = (code: number | null) => {
      clearTimeout(timer);
      clearTimeout(idle);
      options.signal?.removeEventListener("abort", stop);
      live.delete(child);
      resolve({ code, stdout, stderr, timedOut, hung, aborted });
    };
    child.on("error", (error) => {
      stderr += error.message;
      done(null);
    });
    child.on("close", done);
    child.stdin?.on("error", () => {});
    if (!options.talk) return void child.stdin?.end(options.input ?? "");
    options.talk({
      send: (line) => void (child.stdin?.writable && child.stdin.write(`${line}\n`)),
      end: () => child.stdin?.end(),
      wait: (on) => {
        waiting = on;
        if (on) clearTimeout(idle);
        else heard();
      },
    });
  });
}
