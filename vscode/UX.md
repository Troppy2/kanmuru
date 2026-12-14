# Kanmuru panel UX backlog

Top item is done each round. Questions of taste go at the bottom.

## Backlog
(empty: only questions left)

## Needs the engine session (not my files)
- hello: send each command's `choices` (and a `usage` hint) so /command arguments get real suggestions; the panel already uses them when present, and today it only knows /mode and /profile values.
- `src/serve.ts:208` starts every panel with `continue: true`, so a new tab and the `+` button reopen the folder's latest conversation instead of a new one (today that is a broken "New conversation" holding only "There is no run for this project yet."). Panel side is ready: it sends `session-open` when you pick one from History. Suggest: start fresh by default, or accept `{type:"new"}`.
- Sessions are saved with no assistant answer (`said` + `tool` items only), so a reopened conversation ends without the reply.
- An empty "New conversation" session is listed in History; skip sessions with no `said` item.

## Done
- Changed files open inline to their diff (run summary, "files changed" card, Changes window), with an "Open side by side" button. Diffs come from the edit tool calls, else git (branch for runs, HEAD for the folder), else the new file in full.
- Spinner: a crisp pixel bolt lit row by row, replacing the glowing, wobbling one with sparks.
- Hover, press and focus states on every control; ghost text for /command arguments, with a menu of choices.
- kanmuru.path/node/env are read from user settings only (a cloned repo's settings can't pick what runs).
- [x] Tabs: a new tab joins the existing Kanmuru group (no more extra splits); tabs survive a window reload (serializer + setState).
- [x] Critters stay inside a narrowing panel (clamped on resize, strip clips sideways; no more horizontal scrollbar).
- [x] Tool calls: paths shown relative to the project, names capitalized, output folded to one line with +N lines.
- [x] Ghost text for commands (`/mo` → faint `de`), Tab or → takes it.
- [x] Settings sheet (header sliders icon, palette): mode, models, profiles, critters switch, all settings, every command clickable.
- [x] Light theme and 320px pass: accent and bolt deepened on light, critter outlines, diff ink, sheets fit at 320.
- [x] Terminal: the spinner's verb gets the same moving shimmer as the panel (src/ui/style.ts `shimmer`).
- [x] Critters: Kanmuru + 3–4 random cast on a strip above the message box (never over text, no clicks). Run, hop, chase, bonk with a ✦; sit while you type; run off when the conversation starts; pause when hidden; still under reduced motion; `kanmuru.critters` setting turns them off.
- [x] Fixed: badge read "+0 undefined" for summary-only files; light-theme diff ink.
- [x] Agent map (header icon, or click the spinner): lead + agents with their critter sprites from src/ui/art.ts (media/critters.js, made by make-critters.mjs), role · model · tokens, elapsed, detail with command, output and Stop.
- [x] Spinner: animated SVG bolt that charges with sparks, shimmering verb; static under reduced motion.
- [x] History sheet (header clock, palette): search, Today / Last 7 days / Older, rename inline (F2), delete with an inline confirm (Del), Enter opens; `transcript` replays through the live handler.
- [x] Header shows the session title (also the editor tab's title) and a `+N −M` badge; it opens a Changes sheet with the branch and each file's +/- counts; a file opens its diff.
- [x] `+` menu (Attach file, Mention file with icons); attachments as `Image ×` chips; placeholder "Queue another message…" while running.
- [x] `/` opens a command palette: filter box, Context / Session / Model / Commands groups, hints and current values on the right, arrows + Enter; typing `/x` in the box shows matching commands.
- [x] Matched the reference layout (user's screenshot of the reference panel): icon header (history, new), centered pixel mark + wordmark, Recent sessions with relative times, borderless composer row (attach, commands, model as text, mode with bolt, square send).
- [x] Log lines read as sentences: the panel rewrites the engine's shorthand (`task 2 done` → `Task 2 is done.`).
- [x] Permission card shows `$ command` or the path inside it; amber border marks it as a permission.
- [x] preview.cjs: replays sample messages, screenshots dark/light at 320/600 with headless Edge.
- [x] Tool calls: `● Name(arg)` row, status dot, output folded under `⎿`, diffs with +/- colors.

## Questions for you
- Terminal: anything else from the panel you want there (tool-call rows with ⎿ output, a history picker)? Those need the engine's `tool` and `sessions` messages first.
- Critters run off once you send the first message. Want them to stay (sitting) for the whole conversation instead?
- Critter size: 2 screen px per art pixel (~20px tall). Bigger?
- Wordmark font: bold monospace (fits the pixel art, and stays clear of the reference's serif). Want a different face?
- Tests failing in files I don't own (engine session): test/runner.test.ts session cases ("plan mode asks…", "added folders…", "a session takes a goal…").
