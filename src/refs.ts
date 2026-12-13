/**
 * Folders outside the project that you let the team read. They are copied next to
 * the work, so no agent ever gets access to the real folder or to anything else.
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, parse, relative, resolve } from "node:path";
import { home } from "./config.ts";

export const REF_FOLDER = ".kanmuru-refs";
const MAX_FILES = 500;
const MAX_BYTES = 5_000_000;
const MAX_FILE = 200_000;

/** Never copied, whatever folder you allow. */
const SECRET = /(^\.env($|\.(?!example))|\.(pem|key|pfx|p12)$|^id_(rsa|ed25519|ecdsa)|^\.(npmrc|netrc)$|settings\.local\.json$|(credential|secret|passw|token|api[ _-]?keys?)[^.]*(\.(json|txt|ya?ml|toml|ini|csv|cfg|conf|md))?$)/i;
const SKIP_DIR = new Set([".git", "node_modules", ".ssh", ".aws", ".gnupg", ".kanmuru-skills", REF_FOLDER, "__pycache__", ".venv"]);
const BINARY = new Set([".exe", ".dll", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".pdf", ".zip", ".gz", ".7z", ".mp3", ".mp4", ".db", ".sqlite"]);

/** The lines a model uses to ask for a folder. */
export const parseReads = (text: string): string[] =>
  [...text.matchAll(/^[ \t>*-]*READ:\**[ \t]*(.+?)[ \t]*$/gm)].map((m) => m[1].replace(/^[`"']+|[`"'.]+$/g, "")).slice(0, 4);

export const READ_HELP =
  "If you must read a folder or file outside this project, reply with only a line like `READ: C:\\full\\path` and wait. The user is asked, and a copy is made for you.";

const inside = (root: string, path: string) => {
  const from = relative(root, path);
  return !from.startsWith("..") && !isAbsolute(from);
};

/** Why a path cannot be shared, or undefined when it can be offered to you. */
export function refuse(path: string): string | undefined {
  if (!isAbsolute(path)) return "it needs the full path";
  if (!existsSync(path)) return "it does not exist";
  const real = realpathSync(path);
  const lower = real.toLowerCase();
  if (parse(real).root.toLowerCase() === lower || inside(lower, resolve(homedir()).toLowerCase())) return "it is too broad: name a folder inside it";
  if (lower.split(/[\\/]/).some((part) => [".ssh", ".aws", ".gnupg"].includes(part)) || inside(resolve(home()).toLowerCase(), lower)) return "it holds keys or settings";
  if (statSync(real).isFile() && SECRET.test(basename(real))) return "it looks like it holds secrets";
  return undefined;
}

function filesIn(root: string): { files: string[]; skipped: number } {
  const files: string[] = [];
  let skipped = 0;
  let bytes = 0;
  const walk = (dir: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIR.has(entry.name)) walk(full);
      } else if (entry.isFile()) {
        const size = statSync(full).size;
        if (SECRET.test(entry.name) || BINARY.has(extname(entry.name).toLowerCase()) || size > MAX_FILE) skipped++;
        else {
          bytes += size;
          files.push(full);
          if (files.length > MAX_FILES || bytes > MAX_BYTES) throw new Error(`${root} is too big to share. Name a smaller folder inside it.`);
        }
      }
    }
  };
  if (statSync(root).isFile()) files.push(root);
  else walk(root);
  return { files, skipped };
}

/** How much would be copied, so you know what you are saying yes to. */
export function describeRef(path: string): string {
  const { files, skipped } = filesIn(realpathSync(path));
  return `${files.length} file${files.length === 1 ? "" : "s"}${skipped ? `, ${skipped} left out (secrets, binaries or large)` : ""}`;
}

/** Copies into <dir>/.kanmuru-refs/<name>. Returns where, relative to <dir>. */
export function copyRef(source: string, dir: string): string {
  const real = realpathSync(source);
  const base = join(dir, REF_FOLDER);
  mkdirSync(base, { recursive: true });
  // The folder ignores itself, so it never reaches a commit.
  writeFileSync(join(base, ".gitignore"), "*\n");
  const name = `${basename(dirname(real))}-${basename(real)}`.replace(/[^\w.-]+/g, "-").replace(/^[.-]+/, "");
  const top = statSync(real).isFile() ? dirname(real) : real;
  for (const file of filesIn(real).files) {
    const target = join(base, name, relative(top, file));
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(file, target);
  }
  return `${REF_FOLDER}/${name}`;
}
