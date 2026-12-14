// The VS Code side: runs `kanmuru serve` and passes messages between it and the panel.
const vscode = require("vscode");
const { spawn, execFile } = require("node:child_process");
const { existsSync, realpathSync, readFileSync } = require("node:fs");
const { randomBytes } = require("node:crypto");
const { delimiter, isAbsolute, join, relative } = require("node:path");

/** A program on PATH, by full path: Windows would otherwise look in the project folder first. */
/** A setting from the user's own settings only: a folder's settings never pick what runs. */
function userSetting(key) {
  return vscode.workspace.getConfiguration("kanmuru").inspect(key)?.globalValue;
}

function onPath(name) {
  const file = process.platform === "win32" ? `${name}.exe` : name;
  return (process.env.PATH ?? "")
    .split(delimiter)
    .map((dir) => dir.replace(/^"(.*)"$/, "$1"))
    .filter(isAbsolute)
    .map((dir) => join(dir, file))
    .find(existsSync);
}

function findCli(context) {
  const set = userSetting("path");
  if (set) return existsSync(set) ? set : undefined;
  const places = [];
  if (context.extensionMode === vscode.ExtensionMode.Development) places.push(join(context.extensionPath, "..", "src", "cli.ts"));
  if (process.env.APPDATA) places.push(join(process.env.APPDATA, "npm", "node_modules", "kanmuru", "src", "cli.ts"));
  places.push("/usr/local/lib/node_modules/kanmuru/src/cli.ts", "/opt/homebrew/lib/node_modules/kanmuru/src/cli.ts");
  const found = places.find(existsSync);
  // Node will not run TypeScript from inside node_modules, so follow the npm link.
  return found && realpathSync(found);
}

/** One conversation: a panel and the Kanmuru process behind it. */
class Session {
  constructor(context, webview) {
    this.context = context;
    this.webview = webview;
    this.summaries = [];
    this.changed = new Set();
    this.disposables = [];
    webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, "media")] };
    webview.html = this.html();
    this.disposables.push(
      webview.onDidReceiveMessage((message) => this.receive(message)),
      vscode.window.onDidChangeActiveTextEditor(() => this.editor()),
      vscode.window.onDidChangeTextEditorSelection(() => this.editor()),
      vscode.workspace.onDidChangeConfiguration((event) => event.affectsConfiguration("kanmuru.critters") && this.settings()),
    );
  }

  get folder() {
    const active = vscode.window.activeTextEditor?.document.uri;
    return ((active && vscode.workspace.getWorkspaceFolder(active)) ?? vscode.workspace.workspaceFolders?.[0])?.uri.fsPath;
  }

  post(message) {
    this.webview.postMessage(message);
  }

  start() {
    this.stop();
    const folder = this.folder;
    const cli = findCli(this.context);
    const node = userSetting("node") || onPath("node");
    if (!folder) return this.post({ type: "gone", text: "Open a folder first, then start a new conversation." });
    if (!cli) return this.post({ type: "gone", text: "Kanmuru was not found. Run `npm link` in the Kanmuru folder, or set kanmuru.path in Settings." });
    if (!node) return this.post({ type: "gone", text: "Node was not found. Install Node 24.2 or newer, or set kanmuru.node in Settings." });
    const child = spawn(node, [cli, "serve", "--repo", folder], {
      cwd: folder,
      env: { ...process.env, ...userSetting("env"), NO_COLOR: "1" },
      windowsHide: true,
    });
    this.child = child;
    let rest = "";
    let errors = "";
    child.stdout.setEncoding("utf8").on("data", (data) => {
      const lines = (rest + data).split("\n");
      rest = lines.pop();
      for (const line of lines) {
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (this.child === child) this.told(message);
      }
    });
    child.stderr.setEncoding("utf8").on("data", (data) => (errors = (errors + data).slice(-2000)));
    child.stdin.on("error", () => {});
    const gone = (text) => {
      if (this.child !== child) return;
      this.child = undefined;
      this.watch(false);
      this.post({ type: "gone", text });
    };
    child.on("error", (error) => gone(error.message));
    child.on("close", (code) => gone(code ? `Kanmuru stopped with an error.\n${errors.trim()}` : "This conversation has ended."));
    this.editor();
  }

  /** Lets Kanmuru stop its own work first, so nothing is left running. */
  stop() {
    const child = this.child;
    if (!child) return;
    this.child = undefined;
    this.watch(false);
    this.send({ type: "exit" }, child);
    child.stdin.end();
    setTimeout(() => child.exitCode === null && child.kill(), 8000).unref();
  }

  send(message, child = this.child) {
    child?.stdin.write(`${JSON.stringify(message)}\n`);
  }

  told(message) {
    if (message.type === "summary") message.run = this.summaries.push(message) - 1;
    if (message.type === "now") this.watch(message.running && message.mode === "solo");
    this.post(message);
  }

  /** Solo mode writes into your folder, so note which files move while it works. */
  watch(on) {
    if (on && !this.watcher) {
      this.changed.clear();
      this.watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(this.folder, "**/*"));
      const saw = (uri) => {
        const name = relative(this.folder, uri.fsPath).replaceAll("\\", "/");
        if (!/(^|\/)(\.git|node_modules|__pycache__|\.kanmuru)(\/|$)/.test(name) && !(existsSync(uri.fsPath) && isDirectory(uri.fsPath))) this.changed.add(name);
      };
      this.watcher.onDidChange(saw);
      this.watcher.onDidCreate(saw);
      this.watcher.onDidDelete(saw);
    } else if (!on && this.watcher) {
      this.watcher.dispose();
      this.watcher = undefined;
      if (this.changed.size) this.post({ type: "changed", files: [...this.changed].slice(0, 50) });
    }
  }

  settings() {
    this.post({ type: "settings", critters: vscode.workspace.getConfiguration("kanmuru").get("critters") !== false, folder: this.folder ?? "" });
  }

  editor() {
    const editor = vscode.window.activeTextEditor;
    if (editor?.document.uri.scheme !== "file") return;
    const { selection, document } = editor;
    this.post({
      type: "editor",
      file: vscode.workspace.asRelativePath(document.uri, false),
      from: selection.isEmpty ? undefined : selection.start.line + 1,
      to: selection.isEmpty ? undefined : selection.end.line + 1,
    });
  }

  async receive(message) {
    switch (message?.type) {
      case "ready":
        this.settings();
        return this.start();
      case "restart":
        return this.start();
      case "submit":
        if (!this.child) this.start();
        return this.send({ type: "submit", text: String(message.text), images: message.images });
      case "stop":
      case "mode":
      case "answer":
      case "sessions":
      case "session-open":
      case "session-rename":
      case "session-delete":
        return this.send(message);
      case "diff": {
        const run = this.summaries[message.run];
        if (!run?.files.includes(message.file)) return;
        const side = (ref) => vscode.Uri.from({ scheme: "kanmuru-git", path: `/${message.file}`, query: JSON.stringify({ dir: run.gitDir, ref }) });
        return vscode.commands.executeCommand("vscode.diff", side(run.base), side(run.branch), `${message.file} (Kanmuru)`);
      }
      case "diff-text": {
        // The change as text, for the panel to show inline.
        const file = String(message.file ?? "");
        const reply = (diff, note) => this.post({ type: "diff-text", run: message.run, file, diff, note });
        const run = message.run === undefined ? undefined : this.summaries[message.run];
        if (run) {
          if (!run.files.includes(file)) return;
          return reply(await git(run.gitDir, ["diff", "--no-color", "--no-ext-diff", run.base, run.branch, "--", file]));
        }
        if (!this.folder) return;
        const relativeFile = relative(this.folder, isAbsolute(file) ? file : join(this.folder, file)).replaceAll("\\", "/");
        if (!relativeFile || relativeFile.startsWith("..") || isAbsolute(relativeFile)) return;
        const tracked = await git(this.folder, ["diff", "--no-color", "--no-ext-diff", "HEAD", "--", relativeFile]);
        if (tracked) return reply(tracked);
        // New, or not in git: the whole file is the change.
        try {
          const text = readFileSync(join(this.folder, relativeFile), "utf8").split("\n").slice(0, 400);
          return reply(`--- /dev/null\n+++ ${relativeFile}\n@@ new file @@\n${text.map((line) => `+${line}`).join("\n")}`, (await git(this.folder, ["rev-parse", "--git-dir"])) ? "New file" : "Not in git, so this is the whole file");
        } catch {
          return reply("", "The file is gone");
        }
      }
      case "setting":
        if (message.key === "critters" && typeof message.value === "boolean") await vscode.workspace.getConfiguration("kanmuru").update("critters", message.value, vscode.ConfigurationTarget.Global);
        return;
      case "openSettings":
        return vscode.commands.executeCommand("workbench.action.openSettings", "@ext:troppy2.kanmuru-vscode");
      case "title":
        return this.onTitle?.(String(message.title ?? "Kanmuru").slice(0, 80));
      case "open": {
        if (!this.folder) return;
        // Only a file inside this folder, however the path was written.
        const file = relative(this.folder, isAbsolute(String(message.file ?? "")) ? String(message.file) : join(this.folder, String(message.file ?? ""))).replaceAll("\\", "/");
        if (!file || file.startsWith("..") || isAbsolute(file)) return;
        if (!this.changed.has(file) && !existsSync(join(this.folder, file))) return;
        const uri = vscode.Uri.file(join(this.folder, file));
        // Git's side-by-side view when there is one, otherwise the file itself.
        try {
          await vscode.commands.executeCommand("git.openChange", uri);
        } catch {
          await vscode.commands.executeCommand("vscode.open", uri);
        }
        return;
      }
      case "openTab":
        return vscode.commands.executeCommand("kanmuru.openTab");
    }
  }

  dispose() {
    this.stop();
    for (const disposable of this.disposables) disposable.dispose();
  }

  html() {
    const uri = (name) => this.webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, "media", name));
    const nonce = randomBytes(16).toString("base64");
    return readFileSync(join(this.context.extensionPath, "media", "chat.html"), "utf8")
      .replaceAll("{{csp}}", `default-src 'none'; img-src ${this.webview.cspSource} data:; style-src ${this.webview.cspSource}; script-src 'nonce-${nonce}';`)
      .replaceAll("{{nonce}}", nonce)
      .replaceAll("{{css}}", String(uri("chat.css")))
      .replaceAll("{{js}}", String(uri("chat.js")))
      .replaceAll("{{critters}}", String(uri("critters.js")))
      .replaceAll("{{icon}}", String(uri("icon.svg")));
  }
}

/** Git's output, or "" when git is missing or says no. */
function git(dir, args) {
  return new Promise((resolve) => {
    execFile(onPath("git") ?? "git", ["-C", dir, ...args], { maxBuffer: 20_000_000, windowsHide: true }, (error, out) => resolve(error ? "" : out));
  });
}

function isDirectory(path) {
  try {
    return require("node:fs").statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function activate(context) {
  const sessions = new Set();
  const tabs = new Set();
  let sidebar;
  let latest;
  const open = (webview) => {
    const session = new Session(context, webview);
    sessions.add(session);
    latest = session;
    return session;
  };
  const adopt = (panel) => {
    tabs.add(panel);
    panel.iconPath = vscode.Uri.joinPath(context.extensionUri, "media", "icon.svg");
    const session = open(panel.webview);
    session.onTitle = (title) => (panel.title = title);
    panel.onDidChangeViewState(() => panel.active && (latest = session));
    panel.onDidDispose(() => (tabs.delete(panel), close(session)));
  };
  const close = (session) => {
    session.dispose();
    sessions.delete(session);
  };

  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider("kanmuru-git", {
      provideTextDocumentContent(uri) {
        const { dir, ref } = JSON.parse(uri.query);
        return new Promise((resolve) => {
          // A file the run added or removed is empty on the other side.
          execFile(onPath("git") ?? "git", ["-C", dir, "show", `${ref}:${uri.path.slice(1)}`], { maxBuffer: 20_000_000, windowsHide: true }, (error, out) => resolve(error ? "" : out));
        });
      },
    }),
    vscode.window.registerWebviewViewProvider(
      "kanmuru.chat",
      {
        resolveWebviewView(view) {
          sidebar = { view, session: open(view.webview) };
          view.onDidDispose(() => {
            close(sidebar.session);
            sidebar = undefined;
          });
        },
      },
      { webviewOptions: { retainContextWhenHidden: true } },
    ),
    vscode.commands.registerCommand("kanmuru.openTab", () => {
      // A new conversation joins the group the other Kanmuru tabs are in, rather than splitting the editor again.
      const column = [...tabs].map((p) => p.viewColumn).find(Boolean) ?? vscode.ViewColumn.Beside;
      adopt(vscode.window.createWebviewPanel("kanmuru.tab", "Kanmuru", column, { enableScripts: true, retainContextWhenHidden: true }));
    }),
    // After a reload VS Code brings the tabs back; each gets a fresh conversation instead of an empty group.
    vscode.window.registerWebviewPanelSerializer("kanmuru.tab", {
      async deserializeWebviewPanel(panel) {
        adopt(panel);
      },
    }),
    vscode.commands.registerCommand("kanmuru.newChat", () => {
      const session = sidebar?.session ?? latest;
      session?.post({ type: "reset" });
      session?.start();
    }),
    vscode.commands.registerCommand("kanmuru.focus", async () => {
      await vscode.commands.executeCommand("kanmuru.chat.focus");
      sidebar?.session.post({ type: "focus" });
    }),
    { dispose: () => sessions.forEach(close) },
  );
}

module.exports = { activate, deactivate() {} };
