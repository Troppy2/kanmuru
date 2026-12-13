import { runProcess } from "./proc.ts";

const GIT_MS = 120_000;

export async function tryGit(cwd: string, ...args: string[]) {
  return runProcess("git", args, { cwd, timeoutMs: GIT_MS });
}

export async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await tryGit(cwd, ...args);
  if (result.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${(result.stderr || result.stdout).trim()}`);
  return result.stdout.trim();
}

export const repoRoot = (dir: string) => git(dir, "rev-parse", "--show-toplevel");
export const head = (dir: string) => git(dir, "rev-parse", "HEAD");

/** True when `dir` is inside a git repository. */
export async function isGit(dir: string): Promise<boolean> {
  const result = await tryGit(dir, "rev-parse", "--is-inside-work-tree");
  return result.code === 0 && result.stdout.trim() === "true";
}

export async function addWorktree(repo: string, path: string, branch: string, from: string): Promise<void> {
  await git(repo, "worktree", "add", "-b", branch, path, from);
}

/** Stages everything, then lists what differs from `from`. */
export async function stagedChanges(worktree: string, from: string): Promise<string[]> {
  await git(worktree, "add", "-A");
  // -z keeps names with unusual characters exactly as they are.
  const out = await git(worktree, "diff", "--cached", "--name-only", "--no-renames", "-z", from);
  return out.split("\0").filter(Boolean);
}

export async function commitStaged(worktree: string, message: string): Promise<void> {
  const staged = await tryGit(worktree, "diff", "--cached", "--quiet");
  if (staged.code !== 0) await git(worktree, "commit", "-m", message);
}

export const diffFrom = (worktree: string, from: string) => git(worktree, "diff", `${from}..HEAD`);

/**
 * One commit per task on the run's own branch. Returns false on a conflict and
 * leaves the integration worktree as it was.
 */
export async function squashMerge(integration: string, branch: string, message: string): Promise<boolean> {
  const merged = await tryGit(integration, "merge", "--squash", branch);
  if (merged.code !== 0) {
    await git(integration, "reset", "--hard", "HEAD");
    return false;
  }
  await commitStaged(integration, message);
  return true;
}

/**
 * Makes `git push` fail for anything a worker or its tests start. Not a sandbox:
 * a remote with an explicit pushurl still works.
 */
export function noPushEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const prefixes = ["https://", "http://", "ssh://", "git@"];
  const env: NodeJS.ProcessEnv = { ...base, GIT_CONFIG_COUNT: String(prefixes.length), GIT_TERMINAL_PROMPT: "0" };
  prefixes.forEach((prefix, i) => {
    env[`GIT_CONFIG_KEY_${i}`] = "url.kanmuru-no-push://.pushInsteadOf";
    env[`GIT_CONFIG_VALUE_${i}`] = prefix;
  });
  return env;
}
