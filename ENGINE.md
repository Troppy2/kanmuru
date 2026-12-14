# Engine backlog

Engine work for making Kanmuru a real coding harness. Top item is next. One item per round.

## Design notes
- Claude Code: `claude -p --input-format stream-json --output-format stream-json --permission-prompt-tool stdio`,
  after an `initialize` control_request. Each tool that needs approval arrives as
  `control_request {subtype:"can_use_tool", tool_name, input}`; Kanmuru answers with
  `control_response {behavior:"allow", updatedInput} | {behavior:"deny", message}`.
  `--setting-sources project,local` keeps the user's own allow-lists out, so the asks reach Kanmuru.
  (`--permission-prompts host` alone did NOT forward: it refused instead. Verified with haiku 2026-12-13.)
- OpenCode (v2.2): `opencode run` rejects every ask itself ("non-interactive run"), so agent mode drives
  `opencode serve` over HTTP: `POST /api/session` (agent `kanmuru-agent`, model ref, location),
  `GET /api/event` (SSE), `POST /api/session/{id}/prompt {text}`, `permission.asked` ->
  `POST /api/session/{id}/permission/{requestID}/reply {decision: once|reject}`, done on
  `session.execution.succeeded|failed|interrupted` / `session.idle`. Full API at `{server}/openapi.json`.
- One policy (src/permit.ts) decides for both: secrets refused, reads/edits inside the folder allowed,
  commands and anything outside the folder asked (once / this session / deny), `git push` and writes
  under `.git/` asked every time. Read-only commands (ls, cat...) skip the ask. Links are followed.
- History (src/history.ts): `~/.kanmuru/sessions/<id>.json`, items in the live panel format
  (said / answer / problem / tool). Reopening with the same model resumes its own session id; a different
  model gets the conversation written out (`transcriptText`, last 40k chars). Team modes get it too,
  in place of the old 4-exchange summary.

## Backlog
1. [x] src/permit.ts: permission policy + session memory, pure and tested.
2. [x] Claude adapter agent mode: real tools, stdio permission forwarding, tool call events.
3. [x] Solo uses real tools; solo is the default mode; no SHELL: lines or round limit there
   (adapters without agent support still use the old SHELL: path).
4. [x] serve.ts: `{type:"tool", id, name, input, status, output?, diff?}`; "ask" carries command?/path?.
5. [x] OpenCode adapter agent mode through `opencode serve`.
6. [x] History store: sessions with messages, tool calls, mode, model.
7. [x] /history, `/history <n>`, `kanmuru --continue` (`-c`); reopened sessions resume or replay.
8. [x] serve.ts: sessions / session-open / session-rename / session-delete -> sessions / transcript.
9. [x] Proof: free model (opencode:nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b) and claude:haiku each wrote
   hello.py with a bug, ran it, fixed it, showed `55`. History proof: closed, reopened, "what did we just do?"
   answered correctly by the free model.

## Speed and tokens (deterministic, in code)
Measured on 2026-12-13, haiku and the free NVIDIA model, trivial and "run a command" turns.
10. [x] Claude: `--safe-mode` when a call has no MCP servers (else `--disable-slash-commands`): your plugins,
    skills, hooks and CLAUDE.md stay out. Base prompt 8.8k -> 6.6k input tokens (-24%), ~0.3 s faster start.
    (`--bare` would be smaller but needs an API key, not a subscription login.)
11. [x] Claude: `--exclude-dynamic-system-prompt-sections`: the same system prompt in every folder, so a new
    folder reads 5.7k from cache and writes 0.7k instead of writing 2.5k.
12. [x] OpenCode: one warm `opencode serve` per folder for the whole session (max 4, killed on exit), for agent
    mode and for team calls with MCP. Second message: 3.7 s instead of 10.4 s; the ask arrives at 1.8 s instead of 8.2 s.
13. [x] Solo is the default mode: one model, real tools, no plan / worker / review / merge rounds.
14. [x] Reopened conversations with the same model resume its own session (cache hits), instead of re-sending text.
15. [x] Read-only commands (ls, cat, dir, type...) and reads/edits inside the folder never wait for an answer.

## Round 2 (Inah's answers, 2026-12-13)
17. [x] Secrets: Claude's Grep now asks (`--settings` ask rule) and Kanmuru adds a glob that leaves .env/key files
    out; a search aimed at secrets is refused. OpenCode can't rewrite a search, so its grep asks and runs only
    when no secrets file git doesn't ignore is in the folder, or when it names file types.
    Also fixed from the security review: OpenCode's own resource list is what the policy checks; web tools,
    sub-agents and edits with no file are asked.
18. [x] A change of at most `limits.skipReviewLines` (40) added/removed lines that passes the tests merges with
    no review. 0 turns it off. Debug mode always reviews.
19. [x] The panel opens on the folder's latest conversation (sends `transcript` at start).
20. [x] Team-mode workers with an agent-capable model use real tools in their copy and ask like solo; session
    answers are shared. Their prompt tells them they have a shell.
21. [x] One live Claude process per conversation (max 4, killed on exit). Second message 2.4 s (was 3.2 s).
22. [x] Gemini, Groq and OpenRouter: Kanmuru's own tools (src/tools.ts) and loop over their OpenAI-compatible APIs
    (src/adapters/api.ts), keys from GEMINI_API_KEY / GROQ_API_KEY / OPENROUTER_API_KEY. Proven live with
    gemini:gemini-3.5-flash-lite (write, error, fix, 55). Groq and OpenRouter untested live: no keys in the env.
    Antigravity uses OpenCode's HTTP agent (`serverAgent`); untested: `agy` is not installed here.

## Questions for Inah
(answered 2026-12-13: API keys come from environment variables; gemini:gemini-3.5-flash-lite is listed first
in model suggestions. Nothing open.)
