/**
 * Folders that are not git projects (or have no commit yet). Kanmuru copies the
 * folder into a private repository of its own, works there like any project, and
 * copies only the changed files back. Nothing named .git is ever put in your folder.
 */
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { home } from "./config.ts";
import * as git from "./git.ts";
import { within } from "./skills.ts";

/** Never copied: they are rebuilt, not written. */
const SKIP = [".git", "node_modules", ".venv", "venv", "__pycache__", ".next", ".kanmuru-skills", ".kanmuru-refs"];
const MAX_FILES = 5_000;
const MAX_BYTES = 200_000_000;

/** Files worth copying, or an error when the folder is too big to be a project. */
export function listFiles(root: string, maxFiles = MAX_FILES, maxBytes = MAX_BYTES): string[] {
  const own = resolve(home()).toLowerCase();
  const files: string[] = [];
  let bytes = 0;
  const walk = (dir: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return; // A folder you may not open is left alone.
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      // Links are skipped: they can lead anywhere.
      if (SKIP.includes(entry.name) || entry.isSymbolicLink() || resolve(full).toLowerCase() === own) continue;
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        bytes += statSync(full).size;
        files.push(relative(root, full));
        if (files.length > maxFiles || bytes > maxBytes) {
          throw new Error(`This folder is too big to work on (over ${maxFiles} files or ${Math.round(maxBytes / 1e6)} MB). Open kanmuru in a project folder. Questions still work here.`);
        }
      }
    }
  };
  walk(root);
  return files;
}

/** Whether the folder is small enough to copy and build in. */
export function fits(root: string): boolean {
  try {
    listFiles(root);
    return true;
  } catch {
    return false;
  }
}

/** What git tracks or would add: ignored files stay out. Undefined outside git. */
export async function gitFiles(root: string): Promise<string[] | undefined> {
  const out = await git.tryGit(root, "ls-files", "-z", "--cached", "--others", "--exclude-standard");
  if (out.code !== 0) return undefined;
  let bytes = 0;
  const files = [...new Set(out.stdout.split("\0"))].filter((file) => {
    if (!file || file.split("/").some((part) => SKIP.includes(part))) return false;
    try {
      const info = lstatSync(join(root, file));
      if (!info.isFile()) return false;
      bytes += info.size;
      return true;
    } catch {
      return false;
    }
  });
  if (files.length > MAX_FILES || bytes > MAX_BYTES) throw new Error("This folder is too big to copy.");
  return files;
}

/** Makes the private repository from the folder as it is now. Returns its commit. */
export async function seed(source: string, dir: string, files = listFiles(source)): Promise<string> {
  for (const file of files) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    copyFileSync(join(source, file), join(dir, file));
  }
  mkdirSync(dir, { recursive: true });
  await git.git(dir, "init", "-q");
  // Bytes go back to your folder as they came: no line ending rewrites.
  await git.git(dir, "config", "core.autocrlf", "false");
  if ((await git.tryGit(dir, "config", "user.name")).code !== 0) {
    await git.git(dir, "config", "user.name", "local");
    await git.git(dir, "config", "user.email", "local@localhost");
  }
  writeFileSync(join(dir, ".git", "info", "exclude"), `${SKIP.map((name) => `${name}/`).join("\n")}\n`);
  await git.git(dir, "add", "-A");
  await git.git(dir, "commit", "-q", "--allow-empty", "-m", "folder as it was");
  return git.head(dir);
}

/** `git status` of your folder against the private repository. */
export async function folderStatus(dir: string, source: string): Promise<string> {
  const at = ["--no-optional-locks", `--git-dir=${join(dir, ".git")}`, `--work-tree=${source}`];
  const status = await git.git(source, ...at, "status", "--porcelain", "--untracked-files=all");
  const diff = await git.git(source, ...at, "diff", "HEAD");
  return `${status}\n${diff}`;
}

/**
 * Copies what changed between two commits from `from` into your folder. Whatever
 * it replaces or removes is kept in `backup` first.
 */
export async function deliver(from: string, to: string, since: string, until: string, backup: string): Promise<string[]> {
  if (since === until) return [];
  const out = await git.git(from, "diff", "--name-status", "--no-renames", "-z", since, until);
  const parts = out.split("\0").filter(Boolean);
  const changed: string[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const [status, path] = [parts[i], parts[i + 1]];
    const target = join(to, path);
    const there = existsSync(target);
    if (status !== "D") mkdirSync(dirname(target), { recursive: true });
    // A link inside your folder must not send a write somewhere else.
    if (there && (lstatSync(target).isSymbolicLink() || !within(to, target))) continue;
    if (!there && status !== "D" && !within(to, dirname(target))) continue;
    if (there) {
      mkdirSync(dirname(join(backup, path)), { recursive: true });
      copyFileSync(target, join(backup, path));
    }
    if (status === "D") {
      if (there) unlinkSync(target);
    } else copyFileSync(join(from, path), target);
    changed.push(path);
  }
  return changed;
}
