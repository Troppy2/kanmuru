/** A project's parts, such as a frontend and a backend, and how each is tested. */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** As the test command, this means: test whichever parts the change touched. */
export const TOUCHED = "touched";

export interface Part {
  /** "" for the project's own folder. */
  folder: string;
  kind: "node" | "python";
}

/** The parts that have tests: the project's own folder, and the folders in it. */
export function testParts(repo: string): Part[] {
  let folders: string[] = [];
  try {
    folders = readdirSync(repo, { withFileTypes: true })
      // The name goes into a shell command, so only plain names are used.
      .filter((e) => e.isDirectory() && /^[\p{L}\p{N}_][\p{L}\p{N}_ .-]*$/u.test(e.name) && e.name !== "node_modules")
      .map((e) => e.name);
  } catch {}
  return ["", ...folders].flatMap((folder) => {
    const has = (file: string) => existsSync(join(repo, folder, file));
    const parts: Part[] = [];
    if (has("package.json")) {
      try {
        const script: unknown = JSON.parse(readFileSync(join(repo, folder, "package.json"), "utf8")).scripts?.test;
        if (typeof script === "string" && !script.includes("no test specified")) parts.push({ folder, kind: "node" });
      } catch {}
    }
    if (has("pytest.ini") || (has("tests") && (has("requirements.txt") || has("pyproject.toml")))) parts.push({ folder, kind: "python" });
    return parts;
  });
}

/** The parts that any of these changed files belong to. */
export function touched(parts: Part[], files: string[]): Part[] {
  const folders = parts.map((part) => part.folder).filter(Boolean);
  return parts.filter(({ folder }) => files.some((file) => (folder ? file.startsWith(`${folder}/`) : !folders.some((other) => file.startsWith(`${other}/`)))));
}

/**
 * What to run, inside the part's folder of the copy at `dir`. A copy has no installed
 * packages: node installs them there, and Python borrows your project's own venv.
 */
export function partCommands(part: Part, dir: string, repo: string): string[] {
  if (part.kind === "node") {
    const has = (file: string) => existsSync(join(dir, part.folder, file));
    const install = has("package-lock.json") ? "npm ci" : "npm install --no-package-lock";
    return [...(has("node_modules") ? [] : [install]), "npm test"];
  }
  const inside = process.platform === "win32" ? ["Scripts", "python.exe"] : ["bin", "python"];
  const own = [".venv", "venv"].map((venv) => join(repo, part.folder, venv, ...inside)).find(existsSync);
  return [`${own ? `"${own}"` : "python"} -m pytest -q`];
}
