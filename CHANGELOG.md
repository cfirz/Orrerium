# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.6.0] - 2026-12-14

### Added

- Token tracking. Claude Code sessions show the tokens they used —
  input, cache write, cache read and output — on their Agents card, in
  the Flows picker and in a new Tokens section on Stats (tiles plus a
  per-day chart). The counts come from Claude Code's own session
  transcripts, including subagents', read incrementally as hook events
  arrive; only the four numbers are kept. Generic-shape clients can send
  a `tokens` delta on any event. No cost figure, on purpose: prices
  change and Orrerium stays offline. `"tokenTracking": false` turns the
  transcript reads off.
- Flows action log. Tool calls on the orchestrator lane are bars as long
  as the call ran, coloured by kind of work (read, edit, shell, web,
  mcp), with errors in red. A log under the timeline lists every prompt,
  tool call and subagent in order with its target and duration; a mark
  and its row select together, the legend chips filter by kind, and the
  log follows the scrubber. The picker lists sessions with subagents or
  errors first and opens on one.

### Fixed

- A session's project follows it to a new folder. A session was pinned
  to the first folder it reported, so one that started in one project
  and moved to another stayed labelled with the first. The project now
  moves after two events in a row from an unrelated folder; a `cd` into
  a subfolder or up to a parent keeps it, and a single stray event is
  ignored. The Flows picker uses the same rule.
- Frontmatter written by Obsidian's property editor is read correctly.
  Block lists (`tags:` followed by `- item` lines) become lists; before,
  they collapsed into one string, so those notes silently lost their
  tags, application edges and `projects:` links. Single-quoted strings
  lose their quotes, and folded or literal block scalars (`>`, `|`) read
  as one line instead of keeping the indicator.

### Changed

- README and SECURITY.md say what the hook-event log stores: the first
  200 characters of each prompt and tool command, in plain text under
  `data/agent-events/`, for `eventRetentionDays`.

## [0.5.0] - 2026-10-12

Orrerium is now an agent observatory first: the agent panels lead the nav, a
first launch plays a demo of them, and everything that talked to an LLM is gone.

### Added

- Demo replay on a first launch. On the bundled starter vault, before
  any hook event has been logged, the server plays scripted sessions
  over the starter projects. The graph lights up (sparks, subagent rings,
  the vault core), the Agents board has live cards, and Flows and Stats
  show a week of sample history. A `demo` badge in the topbar and a
  banner on the board say what it is. The first real hook event stops
  it for good, and nothing it plays is ever written to `data/`.
  `"demo": false` in `config.json` turns it off.
- The Inbox tab in the topbar shows how many captures are waiting,
  live as `inbox.md` changes, and turns green once the buffer passes
  the triage threshold. Hidden when the inbox is empty.
- `eventRetentionDays` (default 90, `0` keeps everything): hook-event
  day logs older than that are deleted at startup and daily. The log was
  append-only and never pruned.

### Changed

- The inbox counts entries, not lines, toward "ready for triage": it
  flags at 5 captures, the same threshold the vault's `capture` and
  `triage` skills use. It flagged at 10 non-blank lines before, so long
  captures tripped it early. The panel header drops the line count.
- The graph's layout and motion toggles and the note search moved out
  of the topbar into a floating panel over the graph's top-left corner,
  styled like the legend. The topbar is now just the wordmark, the
  panel tabs, and the live dot.
- Tabs reordered around the agents: Brain, Agents, Flows, Stats, then
  Projects, Inbox, Icons. On a narrow screen the tab strip scrolls
  sideways instead of clipping. Escape closes the open note. The active
  tab carries `aria-current`, and the icon-only buttons have labels.
- Flows and Stats parse each day's event log once and reuse it until the
  file changes, instead of re-reading the whole fortnight (about 8 MB on
  a busy machine) on every request.
- Flows lists sessions from the last 14 calendar days, the same window
  Stats counts, rather than the last 14 day files: with gaps in the log
  that reached back a month.
- The live board forgets sessions nobody has heard from in 24 hours.
  They stay in the day logs for Flows and Stats; before, the in-memory
  map, and the snapshot broadcast on every hook event, grew for as long
  as the server ran.

### Removed

- Crons (`#/crons`): the in-process scheduler for headless `claude -p`
  runs, its `/api/crons*` endpoints, and the cron column on Stats. It was
  the one endpoint that started a process, and its only real job — a
  daily inbox count — is what the Inbox tab badge now shows live. Stats
  reports one `sessions` count per day instead of the
  `interactiveSessions`/`cronSessions` split; cron sessions in old logs
  count as ordinary sessions. Leftover `data/crons.json` and
  `data/cron-runs/` are no longer read and can be deleted by hand.
- Ask-your-brain, and with it every LLM call: the ask box and its
  conversation history, `/api/ask` and `/api/ask/history*`, the six
  providers, the retrieval step for oversized vaults, and the `ai`
  section of `config.json` (a leftover block is ignored, with a startup
  warning). Orrerium now makes no outbound network calls at all. Stats
  drops its ask rollup. A leftover `data/ask-conversations.json` can be
  deleted by hand.

### Fixed

- Inbox counting follows the capture skill's entry shape. Every comment
  is stripped, not just the first. Headings of any level are skipped,
  not just `# `. A fenced code block counts as part of the entry above
  it, even when it contains blank lines.
- `[[slug|alias]]` and `[[slug#heading]]` wikilinks render as links
  showing their alias, and count as graph edges. Before, they showed as
  literal text and linked nothing.
- A malformed `Host` header, or a hook event whose `ts` lies past the
  `Date` range, no longer crashes the server. Any request that throws
  answers 500 instead. A `ts` that is invalid or more than a minute in
  the future is replaced by the arrival time, so it can't name a day
  file in 2100 that sorts into every "recent" window. A vault folder
  vanishing mid-rebuild, or the watcher erroring, keeps the last good
  graph instead of exiting. A file vanishing mid-download, or a request
  target that is no URL at all, no longer reaches the crash path either.
- POST bodies are decoded once, after the last chunk: a multi-byte
  character (Hebrew, emoji) split across two chunks of a hook payload
  came out as replacement characters.
- The topbar wordmark now reads Orrerium; it still said BrainOS after the
  rename. The README hero is reshot to match, and its caption now covers
  the subagent rings and arrival flashes it shows.

### Security

- Every request passes a Host/Origin guard before routing: a loopback
  listener only answers its own host names (no DNS rebinding), and
  writes refuse any request a browser marks as coming from another site
  (no cross-site POSTs). The hook relay and `curl` are unaffected.
- Markdown renders raw HTML as text and drops `javascript:`-style
  links. Notes include `.claude/*.md` files scanned from other repos,
  and marked has no sanitizer.

## [0.4.0] - 2026-10-03

### Added

- Subagent activity on the Brain graph. Sessions with subagents in
  flight hold a 15-minute lease instead of the 90s stale window, the
  snapshot carries a `waiting` count ("Waiting on 2 subagents" instead
  of "idle — turn ended"), and each live node grows a second
  counter-rotating ring of one dot per agent in flight.
- Subagents whose type has no node of its own — the built-ins
  (`general-purpose`, `Explore`, `Plan`, …) have no
  `.claude/agents/*.md` file, so nothing on the graph to light — are
  counted on their orchestrator's node instead of vanishing, and their
  spawn ripples it.
- A node flashes once as each live-activity dot reaches it, timed to the
  moment the dot slips under its rim (softer for ambient traffic).
- Clicking a graph node keeps its hover highlight pinned until you click
  somewhere else; hovering another node still previews that one.

### Fixed

- `SubagentStop` no longer retires a subagent that is still running:
  it fires at turn end whether a subagent ran or not (9 of 11 in a
  day's logs followed a `Stop` in sessions that spawned nothing), so
  stops past the cumulative spawn count now close nothing. Blocking
  `Agent` calls close exactly on their own `PostToolUse` instead —
  the call does not return until the subagent finishes — and every
  backgrounded spawn carries a lease so a lost completion cannot light
  a node forever.

## [0.3.0] - 2026-08-19

### Added

- Ask-your-brain answers stream in as they generate, from both providers
  (Claude API and `claude` CLI). `POST /api/ask` with `"stream": true`
  relays the answer as NDJSON delta lines; the plain JSON shape is
  unchanged for scripts.
- Stop button on the ask box: cancels the in-flight answer mid-stream,
  aborts the provider call server-side, and drops the stopped turn from
  the conversation.
- `folderTypes` in `config.json` maps custom folder names (PARA,
  Zettelkasten, …) onto the five built-in note types; the graph, boards
  and colours follow the mapping with no other changes.
- Vaults too big for one context window now go through a local retrieval
  step: BM25 over the notes plus one hop along their wikilinks, filling
  the `ai.maxContextTokens` budget (default 120k). Smaller vaults still
  ship whole and keep the prompt-cache win.
- Stats panel (`#/stats`), backed by `GET /api/stats`: per-day usage
  rollups over the last fortnight's logs — sessions (interactive vs
  cron), tool calls, errors, subagent spawns, active time, top tools,
  cron run health, and ask usage by model.
- Multi-provider ask-your-brain: `ai.provider` now also takes `openai`,
  `gemini`, `grok`, and `ollama` — one OpenAI-compatible adapter behind a
  provider registry, keys environment-only (`OPENAI_API_KEY`,
  `GEMINI_API_KEY`/`GOOGLE_API_KEY`, `XAI_API_KEY`), with new `ai.baseUrl`
  and `ai.keyEnv` overrides for local models and proxies. A missing key now
  fails fast with a message naming the env var instead of a provider 401.
- Agents board sources: every hook event carries a `source`
  (`claude-code` by default), `POST /api/hook-event?source=<slug>` selects
  a per-tool dialect adapter, and any tool can feed the board with a small
  normalized event shape. Cards wear source badges and a source filter row
  appears once a second tool reports.
- Hook installers for other CLIs: `node hooks/install.js --tool gemini`
  wires Gemini CLI (`~/.gemini/settings.json`), `--tool codex` sets Codex
  CLI's `notify` in `~/.codex/config.toml` (turn-complete cards — all Codex
  exposes), and `--print` emits the snippet for manual wiring.

### Changed

- Ask answers report the actual model the `claude` CLI session used instead
  of the "claude-cli default" placeholder (streaming runs only; buffered
  text mode has no way to know).
- `/api/ask` responses name the provider by service (`anthropic`, `openai`,
  `gemini`, `grok`, `ollama`, `cli`); `"api"` remains accepted in config as
  an alias for `anthropic`, and `ai.model` now defaults per provider
  instead of globally to `claude-opus-5`.

### Fixed

- Oversized POST bodies now receive a 413 response instead of a silently
  dropped connection.

## [0.2.0] - 2026-08-18

### Added

- Motion toggle in the graph view, so machines with the OS reduced-motion
  setting enabled can still watch live agent traffic.
- Hook installer that wires up the Agents board in one command.
- CI workflow running `node --test` on Linux, macOS, and Windows, with a
  status badge in the README.
- Contributor guidelines and a security policy.
- Step-by-step first-time setup guide with command snippets and a
  troubleshooting section.
- Animated README hero showing live agent traffic on the graph.

### Changed

- **Renamed the project from BrainOS to Orrerium.**
- Graph motion now defaults to On instead of following the OS
  reduced-motion setting.

### Security

- The `claude` CLI is now spawned directly, without going through a shell.

## [0.1.0] - 2026-08-17

### Added

- Initial public release (as BrainOS): a local-first, read-only dashboard
  over a markdown knowledge vault.
- Interactive graph view of the vault, updating live via `fs.watch`.
- Projects board, inbox view, and ask-your-brain.
- Bundled demo vault in `starter-vault/`, used by default; `ORRERIUM_VAULT`
  or `config.json` selects a real vault.
- Zero-dependency Node server (`node server.js`), with `orrerium.bat` and
  `orrerium.sh` as double-click launchers.

[Unreleased]: https://github.com/cfirz/Orrerium/compare/v0.6.0...HEAD
[0.6.0]: https://github.com/cfirz/Orrerium/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/cfirz/Orrerium/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/cfirz/Orrerium/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/cfirz/Orrerium/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/cfirz/Orrerium/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/cfirz/Orrerium/releases/tag/v0.1.0
