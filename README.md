# Kanmuru

<div align="center">

[![npm version](https://img.shields.io/npm/v/kanmuru?color=green)](https://www.npmjs.com/package/kanmuru)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node 24.2+](https://img.shields.io/badge/Node-%3E%3D24.2-blue)](https://nodejs.org)

**A terminal crew of coding agents.** Claude plans and reviews, smaller models type, and you watch little pixel critters do it.

</div>

## What the screen looks like

```
Kanmuru · the boss plans, the critters type
┌─────────────────────────────────────────────────────────────────┐
│ kanmuru          nemotron-3.5-super-vl   laguna-xs-2.1          │
│ boss             typist                  typist                  │
│ nemotron-3.5     inkling-2-mini          minimax-m3.1-flash      │
│ lightning        typist                  critic                   │
│ typist                                                      │
└─────────────────────────────────────────────────────────────────┘

C:\Users\ijdar
shift+tab changes mode, /help lists the rest
/model swaps a critter, /effort sets how hard they think

┌─────────────────────────────────────────────────────────────────┐
│ ϟ what are we zooming on?                                       │
└─────────────────────────────────────────────────────────────────┘
/ for commands, shift+tab for modes                   build mode
```

## What it does

You type a goal. The lead (Claude) splits it into tasks. Workers (smaller models) edit files in their own git worktrees. The runner runs your tests. The reviewer reads the diff. Approved work lands on a `kanmuru/<run>` branch — your checkout is never touched, and nothing is ever pushed.

```
you → lead (Claude) splits the goal into tasks
      runner (plain code) hands them to workers, up to 3 at once
      each worker edits files in its own git worktree
      runner runs your tests
      reviewer (Claude) reads the diff
      approved work lands on a kanmuru/<run> branch
```

## Setup

Needs Node 24.2+, git, Claude Code, and OpenCode.

```bash
npm install
npm link          # makes the "kanmuru" command available
npm test          # uses a fake model, costs nothing
```

Then, once per project:

```bash
cd your-project
kanmuru init      # or /init inside a session
```

```
Made:
  .kanmuru/README.md
  .kanmuru/KANMURU.md
  .kanmuru/settings.json
  .kanmuru/rules/style.md
  .kanmuru/agents/lead.md
  .kanmuru/agents/workers.md
  .kanmuru/agents/reviewer.md
  .kanmuru/skills/.gitkeep
  .kanmuru/commands/fix-issue.md
Start with .kanmuru/KANMURU.md.
```

The `.kanmuru/` folder is hidden (gitignored, and set to the Windows hidden attribute) so it stays out of your way.

`kanmuru init` creates a `.kanmuru/` folder in your project (it's gitignored and hidden on Windows) with starter instructions for every model role.

## Use

```bash
cd your-project
kanmuru
```

Type what you want done and press Enter. Ctrl+Enter starts a new line. A question is answered straight away, with no workers. When there is work and Kanmuru doesn't know how to test it, it asks before the workers start.

## Modes

Shift+Tab steps through them, or `/mode <name>`.

| Mode | What a goal does |
|------|------------------|
| `build` | the team gets to work |
| `plan` | the lead asks you questions, writes a spec to `.kanmuru/specs/`, then asks: build it, change it, or keep it |
| `ask` | the lead answers. Nothing changes and no run is started |
| `debug` | a bug report: the cause is found first, and the fix needs a test |
| `review` | the critic reads what you have not committed. Say `go`, or what to look hard at |
| `race` | two workers do each task and the critic picks one. Costs about twice as much in worker calls |
| `loop` | rounds of work, until the lead says the goal is met (up to 5 rounds) |

`/ask`, `/debug`, `/review` and the rest do it once without switching. `kanmuru run --loop` is loop mode from the shell.

## Commands

The `/` menu lists only what there is something to do with:

| Command | What it does |
|---------|--------------|
| `/mode` | build, plan, ask, debug, review, race or loop |
| `/agent` | send a helper to look. On its own, lists who has worked |
| `/windows` | split screen: one pane per model |
| `/status` | what each task is doing |
| `/answer 2 use the second option` | reply to a task that is waiting |
| `/stop` or Esc | stop the run |
| `/resume` | carry on the last run |
| `/diff`, `/take` | see the changed files, then merge them into your branch |
| `/usage` | tokens and cost across all runs |
| `/model`, `/effort` | who does what, and how hard they think |
| `/shell` | whether the team may run commands (ask, allow, dangerous, deny) |
| `/add-dir <folder>` | share a folder outside this project |
| `/settings` | tests, setup, skills and MCP servers |
| `/clear`, `/exit` | clear the screen, leave |

Type `/` for the menu. A grey suggestion shows what can come next: Tab or Right takes it, Up and Down pick from the list or recall what you typed. Ctrl+C twice also leaves.

## Shell access

Without it the lead and workers can read, search (grep and glob) and, for workers, edit. `/shell` decides whether they can run commands:

| Shell | What happens |
|-------|--------------|
| `deny` (default) | no commands |
| `ask` | a worker asks for a command, and you approve that one |
| `allow` | the lead and workers run commands without asking |
| `dangerous` | workers run commands freely, but you are asked before destructive ones (`rm`, `mv`, `git push`, etc.) |

```
$ kanmuru shell dangerous
Workers may run freely, ask only on destructive commands shell commands.
```

`allow` is looser than Claude Code itself, which asks before commands that change things. Kanmuru runs models in the background, where there is nothing to click. A shell can reach anything your account can. A run that reads GitHub issues drops back to `ask`, since other people wrote that text. The lead starts in a copy of the project and your checkout is watched, but that does not stop a command that reaches elsewhere. Sub-agents and the critic never get a shell.

## One-off commands

Everything works without a session too:

```bash
kanmuru run "add a slugify function with tests" --test "node --test"
kanmuru status
kanmuru report
kanmuru answer 2 "use the second option"
kanmuru resume
```

A real run looks like this:

```
kanmuru: Claude leads, smaller models do the work.

ϟ what are we zooming on?

◆ nemotron-3.5-super-vl is putting on the thinking cap
  copying this folder to work on

◆ nemotron-3.5-super-vl says  14s, 184.2k tokens
  No — my filesystem access is still read-only only...
```

`--setup "npm ci"` runs once in each new worktree, for projects with dependencies. `--no-test` skips tests, so the review is the only check.

To take the work: `git merge --ff-only kanmuru/<run>` (the report prints the line).

## The screen

The welcome screen shows your crew: Kanmuru's bolt critter and one creature per model, with its job (boss, typist or critic). They hop around until you press a key.

While a run is going, a lightning bolt zooms above the input with a silly verb, a progress bar, the time and tokens, and the task list:

| Mark | Meaning |
|------|---------|
| `»` | being typed, with the model's name |
| `✓` | done, reviewed and merged |
| `·` | waiting its turn |
| `?` | needs your answer |
| `✗` | failed |

A model always gets the same creature: Opus a heap king, Sonnet an owl, Haiku a chick, Big Pickle a toad, DeepSeek a jellyfish, Nemotron a moth. Other models get one of the spares.

## Tokens and cost

`/usage` (or `kanmuru usage`) totals every run: tokens, cost and what was saved. Each new model call is also appended to `~/.kanmuru/usage.jsonl`. "Saved" is an estimate: work that a non-Claude model finished, priced as if Sonnet had done it — minus the lead's planning and the reviews, so the number is honest net savings. While a model is working the token count climbs live for Claude; a call you stop keeps what it had used, without a price.

## No self-attribution

Always on. No model may credit itself: no `Co-Authored-By`, no "generated by" notes, no signatures. Every agent is told, the runner sends back any added line that does it, and commit messages are written by the runner under your own git name.

## Models

In a session use `/model`. From the shell:

```bash
kanmuru model                            # which model does what
kanmuru model lead claude:sonnet         # also: reviewer, escalation, fallback
kanmuru models free                    # list what OpenCode can use
kanmuru model add opencode:nvidia/z-ai/glm-5.3-flash
kanmuru model add claude:haiku
kanmuru model remove opencode:opencode/big-pickle
kanmuru config
```

A new provider or API key is added in OpenCode (`opencode auth login`). Providers in your own OpenCode config are copied to the workers.

## Effort

```bash
/effort lead high        how hard the lead thinks
/effort workers low      the same for workers, reviewer, escalation or fallback
/effort all default      back to each model's own default
kanmuru effort lead high the same from the shell
```

Levels are low, medium, high, xhigh and max. Claude models get them as Claude Code's `--effort`. OpenCode models get them as a variant (`provider/model#high`). Many OpenCode models have no variants: those run at their default and Kanmuru says so. Higher effort costs more tokens.

## Skills

Your Claude skills work with every model and load only when needed. Each agent sees one line per skill (name and description). The lead names the skill a task needs, and a worker can open another. Skills come from `~/.claude/skills` and the project's `.claude/skills`; add folders with `skills.dirs`.

```bash
kanmuru skill list
kanmuru skill hide promo-video                   # never offer it
kanmuru skill pin simple-design                  # always paste it in, for workers
kanmuru skill pin .claude/rules/my-rules.md --for reviewer
```

Only the `.md` and `.txt` files of a skill are copied into a worker's folder, so skills that run scripts or spawn agents will not work as they do in Claude Code. A skill a worker opens goes to that model's provider: hide any you do not want sent. Plugin skills are not included.

## MCP servers

The lead and the workers get the servers you add here, and no others: not the ones set up in Claude Code, claude.ai or OpenCode.

```bash
kanmuru mcp add docs https://example.com/mcp
kanmuru mcp add files -- npx -y some-mcp-server
kanmuru mcp login docs                  # a server that wants you to sign in
kanmuru mcp remove docs
```

In a session it is `/mcp ...`. An address that starts with http is a web server; anything else is a program, and goes after `--`. `mcp login` opens your browser, where you approve it. That signs in OpenCode's models; a Claude model may not share the sign-in.

A server that is not connected is named once, with what to do about it, and the model is told not to go looking for a stand-in. OpenCode needs a few seconds to connect, so calls with servers take that much longer to start.

Each server adds tokens to every call. A server can act outside the project (a browser server drives your real browser, others can create or delete your data) and is used **without asking**, so add only what a task needs. A run that reads GitHub issues has MCP servers off.

## Settings

`~/.kanmuru/config.json`, or `kanmuru.config.json` in a project. A project file cannot choose programs, servers or folders (`opencodePath`, `mcp`, `providers`, `inheritProviders`, `skills.dirs`), and it can only pin skills by name or `.md` files inside the project. Its `test` and `setup` are suggestions: nothing runs until you accept one. It can lower your limits but not raise them. Kanmuru runs a project's tests, so use it on projects you trust.

| Setting | Default |
|---------|---------|
| `planner` | `claude:opus` |
| `reviewer` | `claude:sonnet` |
| `workers` | two free OpenCode models |
| `escalation` | `claude:sonnet`, takes over after 2 failed tries |
| `fallback` | `claude:haiku`, when every worker provider fails, or the lead or critic hangs |
| `limits.parallel` / `tasks` / `minutes` | 3 / 4 / 60 |
| `limits.usdPerRun` / `tokensPerRun` | 5 / 5,000,000 |
| `limits.idleMinutes` / `rounds` / `shellRounds` | 3 / 5 / 8 |
| `shell` | `deny`: no commands. `ask`, `allow` or `dangerous`, see Shell access |

Costs are list prices. On a subscription they are not what you pay.

## What is protected, and what is not

Protected:

- Nobody has a shell by default (`shell: deny`). With `ask`, "allow" runs exactly the commands you were shown, once. With `allow`, the lead and workers run commands on your computer without asking. With `dangerous`, workers run freely but you are asked before destructive ones (`rm`, `mv`, `git push`, etc.).
- `git push` to a normal remote fails for anything Kanmuru starts.
- A change to `package.json`, `.env`, agent settings or CI files waits for you. Your "allow" covers the file as it is then.
- The run stops if your checkout changes. Do not edit the same project during a run.

Not protected:

- This is not a sandbox. Your test command runs code the workers wrote, on your computer.
- Workers send your code to their model providers. Free models may keep or train on it.
- A remote with its own `pushurl` is not blocked.

## Adding another harness

Write one file in `src/adapters/` that implements `Adapter.run` (prompt in, reply, session id and token counts out), then register it in `src/cli.ts`. Antigravity is not done yet.

Run files and worktrees stay in `~/.kanmuru/runs/`. Remove old ones with `git worktree remove <path>` when you no longer want them.

---

<div align="center">

Built with [OpenCode](https://opencode.ai) · [Claude Code](https://claude.ai/code)

</div>