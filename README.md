# Kanmuru

**A terminal crew of coding agents.** A lead model plans and reviews, smaller models type, and you watch little pixel critters do it.

[![Node 24.2+](https://img.shields.io/badge/node-%3E%3D24.2-blue)](https://nodejs.org)

![The Kanmuru welcome screen: one pixel critter per model, labelled boss, typist or critic](docs/screenshots/welcome.png)

- **Mix models.** Put a strong model in charge and let cheap or free ones write the code.
- **Parallel and isolated.** Each worker edits in its own git worktree, up to 3 at once.
- **Checked before it lands.** Your tests run, then a reviewer reads the diff.
- **Your checkout stays put.** Approved work goes to a `kanmuru/<run>` branch. Kanmuru does not push it.

## Contents

[How it works](#how-it-works) · [Install](#install) · [Quick start](#quick-start) · [Modes](#modes) · [Commands](#commands) · [Models and profiles](#models-and-profiles) · [Configuration](#configuration) · [Security](#security) · [Development](#development)

## How it works

```
you -> lead splits the goal into tasks
       runner (plain code) hands them to workers
       each worker edits files in its own git worktree
       runner runs your tests
       reviewer reads the diff
       approved work lands on a kanmuru/<run> branch
```

![A run in progress, with a task being written by a worker](docs/screenshots/run.png)

![A finished run: one task reviewed and merged, with tokens and cost for each model](docs/screenshots/result.png)

## Install

You need [Node](https://nodejs.org) 24.2 or newer, git, and at least one of:

- [OpenCode](https://opencode.ai), for any provider it supports, including free tiers
- [Claude Code](https://claude.ai/code), for `claude:` models

```bash
git clone https://github.com/Troppy2/kanmuru.git
cd kanmuru
npm install
npm link        # makes the "kanmuru" command available
```

## Quick start

```bash
cd your-project
kanmuru init    # optional: adds a .kanmuru folder
kanmuru
```

Type what you want done and press Enter. Ctrl+Enter starts a new line. A question is answered straight away, with no workers. When there is work and Kanmuru does not know how to test it, it asks before the workers start.

Model names are `<harness>:<model>`, such as `claude:sonnet` or `opencode:provider/model`. Free tiers change often, so if a default model cannot run, pick another with `/model`.

Everything also works without a session:

```bash
kanmuru run "add a slugify function with tests" --test "node --test"
kanmuru status
kanmuru report
kanmuru answer 2 "use the second option"
kanmuru resume
```

`--setup "npm ci"` runs once in each new worktree. `--no-test` skips tests, so the review is the only check. To take the work, run the `git merge --ff-only kanmuru/<run>` line the report prints.

The folder does not have to be a git project. Kanmuru works on a private copy in `~/.kanmuru/runs/` and copies back only the files that changed, keeping what it replaced.

## VS Code

Kanmuru also runs in a VS Code side panel, with buttons for its questions, side-by-side diffs, and pictures you can paste in. See [vscode/README.md](vscode/README.md).

## Modes

Shift+Tab steps through them, or `/mode <name>`.

| Mode | What a goal does |
|------|------------------|
| `solo` | one model edits your folder directly, and asks before running commands. Set `"mode": "solo"` in your config to start here |
| `build` | the team gets to work |
| `plan` | the lead asks you questions, writes a spec to `.kanmuru/specs/`, then asks: build it, change it, or keep it |
| `ask` | the lead answers. Nothing changes and no run is started |
| `debug` | a bug report: the cause is found first, and the fix needs a test |
| `review` | the critic reads what you have not committed |
| `race` | two workers do each task and the critic picks one |
| `loop` | rounds of work, until the lead says the goal is met |

## Commands

![The command menu, below the profile list and the model for each role](docs/screenshots/commands.png)

| Command | What it does |
|---------|--------------|
| `/agent <question>` | send a helper to look while you carry on. It can read, not change |
| `/windows` | split screen: one pane per model |
| `/status` | what each task is doing |
| `/answer <task> <text>` | reply to a task that is waiting |
| `/stop` or Esc | stop the run |
| `/resume` | carry on the last run |
| `/diff`, `/take` | see the changed files, then merge them into your branch |
| `/usage` | tokens and cost across all runs |
| `/model`, `/profile`, `/effort` | who does what, and how hard they think |
| `/shell` | whether the team may run commands |
| `/add-dir <folder>` | share a folder outside this project |
| `/settings` | tests, setup, skills and MCP servers |

Type `/` for the menu. It lists only what there is something to do with. Tab or Right takes the grey suggestion.

A model that says nothing for 3 minutes (`limits.idleMinutes`) is stopped, and another takes over.

## Models and profiles

```bash
kanmuru model                          # which model does what
kanmuru model lead claude:sonnet       # also: reviewer, escalation, fallback
kanmuru model add claude:haiku         # add a worker
kanmuru model remove claude:haiku
kanmuru effort lead high               # low, medium, high, xhigh or max
```

Add a provider or API key with `opencode auth login`.

### Profiles

A profile switches every role at once. Each is a file you write in `~/.kanmuru/profiles/`:

```json
{
  "about": "Sonnet leads, smaller models type",
  "planner": "claude:sonnet",
  "workers": ["claude:haiku"],
  "reviewer": "claude:sonnet",
  "escalation": "claude:opus",
  "fallback": "claude:haiku",
  "effort": { "lead": "medium" }
}
```

```bash
kanmuru profile           # list them
kanmuru profile <name>    # switch, or /profile <name> in a session
```

### Tested models

If `~/.kanmuru/models.json` exists, `/model` offers only the models it lists, plus `claude:` models. Use it to keep out models that do not work on your machine. `lead` says whether a model may be the lead.

```json
{ "models": [{ "model": "opencode:provider/model", "seconds": 8, "lead": true }] }
```

## Configuration

Settings live in `~/.kanmuru/config.json`, or `kanmuru.config.json` in a project.

| Setting | Default |
|---------|---------|
| `planner` | `claude:opus` |
| `reviewer`, `escalation` | `claude:sonnet` |
| `workers` | two free OpenCode models |
| `fallback` | `claude:haiku` |
| `limits.parallel` / `tasks` / `minutes` | 3 / 4 / 60 |
| `limits.usdPerRun` / `tokensPerRun` | 5 / 5,000,000 |
| `shell` | `deny` |

Close to `tokensPerRun` a run does not stop: each worker starts a fresh, short session and carries on. `minutes` and `usdPerRun` still stop it.

In a project with several parts, such as a frontend and a backend, choose **Test what changes** (or type `/test touched`): each part's tests run only when its files change.

An agent does not sit and wait for a long command. After 20 seconds (`limits.backgroundSeconds`) it moves to the background, the agent carries on, and gets the output when it is ready.

A project can lower your limits but not raise them, and its `test` and `setup` commands are only suggestions until you accept them.

### The .kanmuru folder

| Path | What it is |
|------|------------|
| `KANMURU.md` | told to every model |
| `rules/*.md` | more of the same, one subject per file |
| `agents/lead.md`, `workers.md`, `reviewer.md` | told to that role only |
| `skills/<name>/SKILL.md` | guides a model opens when it needs one |
| `commands/<name>.md` | your own `/name` |
| `settings.json` | settings for the project |

A project you cloned brings its own instructions, commands and settings. **Read them before you run Kanmuru in it.**

### Skills and MCP servers

Skills in `~/.claude/skills` and the project's `.claude/skills` work with every model. A skill a worker opens is sent to that model's provider, so hide any you do not want sent with `kanmuru skill hide <name>`.

```bash
kanmuru mcp add docs https://example.com/mcp
kanmuru mcp add files -- npx -y some-mcp-server
kanmuru mcp login docs
kanmuru mcp remove docs
```

The lead and workers get only the servers you add here, and use them without asking. Add only what a task needs.

## Security

**Kanmuru is not a sandbox.** Your test command runs code the models wrote, on your computer.

`/shell` decides whether models can run commands:

| Setting | What happens |
|---------|--------------|
| `deny` (default) | no commands |
| `ask` | a worker asks for a command, and you approve that one |
| `allow` | the lead and workers run commands without asking |
| `dangerous` | plain file reads inside the folder (`dir` and `type` on Windows, `ls` and `cat` elsewhere) run on their own. Every other command asks you first. Models get no shell of their own |

A shell can reach anything your account can.

Also worth knowing:

- A change to `package.json`, `.env`, agent settings or CI files waits for your approval.
- `git push` to a normal remote fails for anything Kanmuru starts. A remote with its own `pushurl` is not blocked.
- Your code is sent to your model providers. Free models may keep it or train on it.

## Development

```bash
npm test             # uses a fake model, costs nothing
npm run typecheck
```

To add another harness, write one file in `src/adapters/` that implements `Adapter.run`, then register it in `src/cli.ts`.

Run files and worktrees stay in `~/.kanmuru/runs/`. Remove old ones with `git worktree remove <path>`.
