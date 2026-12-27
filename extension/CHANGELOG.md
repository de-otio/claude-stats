# Changelog

All notable changes to the Claude Stats VS Code extension are documented here.

## 0.28.1 — 2026-12-27

### Security

- **Dependency updates that clear every open advisory.** In the installed
  extension this is `semver` 7.8.6 (moderate, slow parsing of crafted version
  ranges). `cross-spawn` 7.1.2 (critical, Windows command injection) and `hono`
  4.13 (low) are in the command line tool's dependencies. The others are
  in the web dashboard or in development tools, which the extension does not
  contain. Details are in `doc/user-doc/known-advisories.md`.

### Changed

- The translation library moved to its next major version (i18next 27). Texts
  are unchanged.

## 0.28.0 — 2026-12-27

### Added — a person's own time per repo

- **`claude-stats human-time`** estimates, from your transcripts, how many
  minutes you spent per day and repo, as JSON. Each message you typed gets the
  time since your previous one, up to a cap (10 minutes by default). The time
  goes to the repos whose files changed in that turn, else to the repo of the
  message's folder. Agent, peer and scheduled messages are not counted.
- **`claude-stats human-time-events`** exports the events of one computer, and
  `human-time --import` merges them, so time on two computers is not counted
  twice. The file holds no text or paths, and only the repos of the owners you
  name. claude-stats does not send it anywhere.
- **Folder labels.** `--labels` splits one repo into several projects by
  folder. A message without file changes follows its session.
- The rule and its known errors are in `doc/user-doc/human-time.md`.

### Changed

- The database schema is now version 31. `collect` records the folder and repo
  of each checkout, so time in a worktree that is deleted later can still be
  assigned.

## 0.27.1 — 2026-12-03

### Fixed

- **A prompt sent while a background subagent was still running could be
  left without its backend mark**, because the subagent's rows moved the
  turn's matching window past the mark. Only the session's own rows bound
  the window now. A wrong backend was never assigned; such turns showed as
  unmarked. Run `claude-stats repair backends` once to restamp.
- **Turns from before you installed the hooks were counted as unmarked**,
  which reads as a hook failure. `status` and `repair backends` now report
  them on their own line as not assessed.

## 0.27.0 — 2026-12-03

### Added — turns on more than one backend

- **Backend marks.** Some setups send part of their turns to a backend other
  than the login, such as a company gateway reached through
  `ANTHROPIC_BASE_URL`. Such a backend may write all-zero usage, so its turns
  silently cost $0. A `UserPromptSubmit` hook per backend now logs one line
  per prompt to `~/.claude-stats/backend-marks.jsonl`. `collect` reads the
  file incrementally and stamps every turn with its backend: `default` (the
  login), a label you choose, or not assessed. A turn reported as on a
  backend is always on it; only a failed hook leaves a turn unmarked.
  `claude-stats repair backends [--dry-run]` restamps from the whole file.
- **Usage estimate.** Each turn now carries a character-count estimate of
  its input and output tokens (about 4 characters per token). It is a lower
  bound: context resent with every request is not counted. The new
  `backends.<label>` config block sets a backend's currency, model aliases and
  rates. Without a configured rate the estimate uses list rates in USD and
  says so. A model with no rate is named and estimated at 0.
- **Where it shows.**
  - `get_stats` and the dashboard summary carry `byBackend`: turns, responses
    and measured cost per backend, and the estimate for each non-login
    backend.
  - `report` prints one line per non-login backend.
  - `status` and `get_status` report the hooks' health, including unmarked
    turns and zero-usage responses that have no mark.
  - The estimate is never added to a total. Users with one backend see no
    change.
- New user guide: `doc/user-doc/backends.md`.

### Changed

- Schema V29 adds `messages.backend` and the marks tables, and V30 adds the
  estimate columns. Both are additive. Run `claude-stats backfill` to fill in
  the estimate for turns collected before this version.

## 0.26.0 — 2026-11-11

### Added — what a model switch would cost

- **`claude-stats reprice`** and the MCP tool **`reprice_period`** price one
  model's tokens over a date range at another model's rates, per token
  category (input, output, cache write at the 5-minute and 1-hour TTL, cache
  read). The long-context tier, fast mode and US-only inference apply to both
  sides by each model's own rules. A fast-mode request repriced to a model
  with no published fast rate is counted as unpriced and disclosed, never
  priced at the standard rate; an unknown model id is refused, never priced at
  $0. The figure is an equal-token-volume upper bound, and every surface says
  so.
- **Cost per successful task by model and reasoning effort**:
  `claude-stats cost-per-task --group-by model_effort` and `get_cost_per_task`
  with `groupBy: "model_effort"` give one row per (model, effort) with tasks,
  success rate and cost per successful task. A row with too few observed tasks
  shows no rate or cost. Messages with no recorded effort form their own row
  and are never folded into a tier, and the share of spend that carries an
  effort tag is reported. The daily recap carries the same split; its cache
  rebuilds once after the upgrade.

### Added — per-request records (schema V28)

- **Claude Code's `api-request` transcript lines are now recorded per
  request**: request id, session, agent, timestamp and a shape hash, joined to
  the assistant message that the request produced. Only the head of each line
  is read, never the request body, and a line that does not parse is counted,
  not stored. Request lines for a session that has not been collected yet are
  held back and stored when the session appears.
- **`claude-stats repair request-records [--dry-run] [--force]`** backfills
  the records from the transcripts that still exist. It is resumable, takes
  the shared lock and writes a backup of the database first.
- **The upgrade migrates the database once on first open**, in a single
  transaction, and adds no backfill unless you run the repair command. The
  records are collected from this release on; nothing reads them yet except
  the repair command. A cold collect is about 6% slower than before; an
  everyday incremental collect is not slower.

### Fixed

- **Team and organisation totals price fast-mode and US-only requests.** The
  figure synced for the team dashboard and per-member totals priced each
  session from its token totals at the standard rate, so fast-mode (2×) and
  US-only (1.1×) requests were missed. It now uses the same per-request
  prices as the other views, and a session that used several models is priced
  per model, not all at its first model. Estimated cost in team views rises
  for users with fast-mode or US-only requests; days already synced may keep
  the old figure on the server until they are sent again.

## 0.25.0 — 2026-11-10

### Added — Claude Fable 5.2, fast mode and US-only inference

- **Claude Fable 5.2 and Mythos 5.2 are priced** at $8 / $40 per million
  input / output tokens, cache reads $0.20, cache writes $10 (5 minutes) and
  $16 (1 hour). Before this release both cost $0 and were reported as an
  unknown model until the pricing cache refreshed.
- **Fast mode is priced per request.** A fast request on Fable 5.2, Mythos
  5.2, Opus 5.5, Opus 5 or Opus 4.8 costs 2× the standard rate on every token
  category, as published. A fast request on a model with no published fast
  rate is not priced at the standard rate; it is shown as unpriced, like an
  unknown model. Totals for an unbounded period ("all") come from the hourly
  rollup, which does not record speed; when fast-mode requests are in such a
  total, the CLI, the dashboard and `get_stats` say how many were priced at
  the standard rate.
- **US-only inference** (`inference_geo: "us"`) is priced at 1.1× on Claude
  4.6 and later models, including Haiku 5.5's long-context tier.
- **The cache-TTL fit, context-carry, context-bloat and auto-compact
  analyses price each request at the rate it was billed at**, so fast, US and
  Haiku 5.5 long-context requests are no longer read at the base rate there.
- **A `frontier` model tier** (Fable, Mythos) sits above `top` (Opus), so the
  tier-mismatch check also compares Opus against Fable.
- **Energy**: Fable and Mythos have no published energy figure and are
  counted at the Opus rate; the Energy tab marks those totals "at least".
- **`get_plan_mechanics_reference`** includes the Fable 5.2 launch
  allowance, which runs until 2026-11-16.

### Added — reasoning effort

- **Spend by reasoning-effort tier** (schema V26): `get_stats` splits tokens
  and cost by effort tier, per model and overall; `get_agent_cost` and
  `claude-stats agents` split each agent type's spend by tier, with the share
  of cost that carries an effort tag; `get_session_detail` shows effort per
  message. Rows from before Claude Code recorded effort stay untagged, never
  folded into a tier.
- **A `high-effort-low-output` check** in `get_efficiency_hints` flags long
  runs of high-effort turns that are mostly tool round trips with little
  output.

### Fixed

- **Haiku 5.5 requests over 100,000 tokens are priced at the long-context
  rate** (5× every column), per request (schema V27). They were priced at the
  base rate.
- **Sonnet 5.5 and Haiku 5.5 have built-in rates**, so a first run, an
  offline machine or a failed pricing fetch no longer costs them at $0.
- **Subagent output from Claude Code before 2.1.307** is placeholder token
  counts; those rows are flagged and left out of output-based measures, and
  the share of spend on them is disclosed.
- **Session durations survive transcript trimming**: when Claude Code
  rewrites a transcript shorter, the stored active time and median response
  time are no longer overwritten with the smaller values.
- **Collection is faster**: the `api-request` lines Claude Code 2.1.300+
  writes (about a fifth of transcript bytes) are skipped before parsing and
  kept out of the transcript archive; a cold collect took about 28% less
  time. Unparseable lines are stored truncated to 200 bytes.

## 0.24.1 — 2026-10-22

### Fixed

- **Usage and cost from Workflow-tool agents were never counted.** Agents
  started by the Workflow tool write their transcripts under
  `<session>/subagents/workflows/<workflow>/`, a level the scanner did not
  search, so their tokens and dollars were missing from every total, day, model
  and agent view. They are now collected as subagent sessions of the session
  that ran the workflow, with their agent type and spawn depth. Only
  `agent-<id>.jsonl` files are taken from that level, so the workflow's
  `journal.jsonl` is not mistaken for a session. On the next collect after the
  upgrade the missing history is read from the transcripts still on disk and the
  stored dollar figures for past days are recalculated once; no repair command
  is needed. Days whose transcripts Claude Code has already deleted cannot be
  recovered.

## 0.24.0 — 2026-10-06

### Added — where the spend goes: agent types and skills

- **Agent type, spawn depth and skill are recorded** (schema V25). Each
  subagent session now stores its agent type (built-in such as `Explore`, or
  a name you chose, such as `my-reviewer`), how deep it sits in the spawn
  chain, and the id of the tool call that spawned it; each message stores the
  skill that was running. Nothing is read from a subagent's description or
  prompt. A missing value stays empty rather than being guessed, and a newer
  sync snapshot from an older device never clears one that is known.
- **`claude-stats repair agent-attribution`** fills these in for history that
  was collected before this release, from the transcripts still on disk. It
  runs once, takes a backup first, and `--dry-run` prints counts only.
  Sessions whose transcript Claude Code has already deleted stay "unrecorded".
- **`claude-stats agents`, the `get_agent_cost` MCP tool and an "Agents &
  skills" dashboard card** show, for a period, the main-conversation versus
  subagent split, how much of the subagent spend has a recorded agent type
  (shown first, so the day capture began reads as a step), spend by agent
  type, spend while a skill was running, and spend by spawn depth. They
  describe spend; they do not judge it. The MCP payload carries no session
  ids, message uuids or paths.

### Fixed

- **Session tool counts and model lists were incomplete** for sessions
  collected in several passes: each pass overwrote them with only the newly
  appended part of the transcript. They are now rebuilt from the session's
  message rows, and a one-time migration (V24) recomputes every session, which
  also corrects sessions merged in through sync. Token totals do not change.
- **An incremental collect now picks the same usage carrier as a full
  parse** when one response's entries straddle two collects. This moves a
  tiny amount of cost (about 0.015% on one real history) on some sessions.
- **Team tool counts were always empty.** The team aggregate read the wrong
  shape of the stored tool counts, so nothing synced. They now sync, with each
  tool name reduced to a Claude Code built-in name, `mcp` (any MCP tool) or
  `custom`; MCP server names and your own tool names never leave the machine.
  The backend resolver change that enforces the same rule ships separately.

### Changed

- **`export` emits an explicit list of session fields.** Agent type, spawn
  depth and the spawning tool-call id are left out unless you pass
  `--include-agent-names`; every other field is unchanged.
- **Pre-repair database backups are owner-only** (mode 0600), since the copy
  holds the whole local store.
- **Dependencies:** `sharp` 0.35.5 (librsvg advisory) and `proxy-addr` 2.0.8
  (bundled through the MCP SDK). The extension's shipped tree audits clean; see
  `doc/user-doc/known-advisories.md`.

## 0.23.3 — 2026-09-26

### Fixed — Claude Opus 5.5 usage showed $0

- **Claude Opus 5.5 is priced.** `claude-opus-5-5` had no rate row, so the
  point-release rule correctly refused to inherit Opus 5's rates, and every
  Opus 5.5 request was costed at $0 as an unknown model. With Opus 5.5 as the
  default Claude Code model, that zeroed almost the whole dashboard while the
  token counts stayed correct. It is now priced at the published rates: $4
  input, $20 output, $5 / $8 for 5-minute / 1-hour cache writes, and $0.20
  for cache reads (0.05× input, not the usual 0.1×). Costs are computed when
  they are read, so past Opus 5.5 usage is repriced as well.
- **The pricing auto-refresh works again.** The redesigned pricing page put
  the model table under a two-row header and added a tagline to each model
  name, so the parser found no table and every weekly refresh failed without
  saying so. It now reads the new layout (all 18 published models, each
  identical to the shipped table as of 2026-09-26), and it never takes base
  rates from the Batch or Fast-mode tables.

## 0.23.2 — 2026-09-23

### Fixed — reported cost goes up for sessions that used subagents

- **Subagent usage is counted again** ([#90](https://github.com/de-otio/claude-stats/issues/90)).
  Current Claude Code writes a subagent's transcript under its parent
  session's own directory, `<project>/<sessionId>/subagents/`, and the
  scanner only looked one level up, in `<project>/subagents/`. No subagent
  token was recorded, so every cost, token and session figure was understated
  for any session that used the Agent/Task tool — by how much depends on how
  much the session delegated; on one contributor's machine the missing
  subagent usage added about half again to those sessions' cost. Both layouts
  are now scanned, with the same symlink refusal at every level.
- Each subagent becomes its own session (`agent-<id>`), linked to its parent
  and counted in the parent's project. Entries in the new layout carry the
  parent's session id, so this is done explicitly: a subagent never merges
  into or overwrites its parent's row. Subagents take their parent's
  interactive flag, so they appear in the default (non-CI) views.
- Nothing to run. The next collection picks up every subagent transcript
  still on disk and re-prices the five-hour usage windows once. Transcripts
  Claude Code has already cleaned up cannot be recovered.

### Dependencies

- `@huggingface/transformers` 4.3.0 and `onnxruntime-node` 1.30.0 (upstream
  now pins both together). The extension's `sharp` and `adm-zip` overrides are
  gone — upstream's own pins cover them — and the CLI's `sharp` floor moves to
  0.35.4 for a libheif advisory. Shipped trees audit clean; see
  `doc/user-doc/known-advisories.md`.

## 0.23.1 — 2026-09-13

### Fixed

- **`claude-stats repair dedupe` no longer aborts when another process holds
  the database.** On its first real run it died with `database is locked`:
  the VS Code extension's collector and MCP servers from other sessions all
  share the file, and one of them held a write transaction past the store's
  five-second wait. The repair had done everything right up to that point —
  backup written, lock released, work resumable — but a command the release
  notes tell everyone to run should not need a second try. It now waits up to
  thirty seconds for a competing writer and, if still busy, backs off and
  retries the collection pass, which is checkpoint-driven and resumes with the
  files not yet parsed. Anything other than a busy signal still fails
  immediately.
- **The cost-basis disclosure stops telling you to run a repair you have
  already run.** Once a repair has completed, the rows still marked
  `pre-dedupe` are exactly the ones with no transcript left, so the line now
  says that instead — same numbers, honest advice. Per-session labels are
  unchanged.
- **Running the test suite no longer writes snapshots of your real database
  into `~/.claude-stats/`.** Three code paths — the two repair commands and
  the account re-attribution pass — took their backup source from the default
  database path instead of from the store they were operating on. Under test
  that store is a fixture, so every full run copied the live 200 MB file into
  the home directory under a synthetic-clock name (`…-1700000005000` and the
  like). Those files are safe to delete. All three now back up the store's own
  file, with the write-ahead log included.

## 0.23.0 — 2026-09-12

### Fixed — reported cost changes for everyone

**Every cost figure this tool reports moves in this release, and most move
down by half or more.** If you upgrade and your all-time spend looks wrong,
it is the *old* number that was wrong. Two independent defects, both
producing confidently wrong figures rather than missing ones:

- **Each API response was counted once per content block.** Claude Code
  writes one response to the transcript as several entries — one for the
  thinking block, one for the text, one per tool call — and every entry
  repeats the whole response's usage. The parser deduplicated on the entry's
  own uuid, which is distinct per entry, so a three-block response was summed
  three times. Measured on three samples: **1.94× on cache reads, 2.6× on
  output tokens, 2.03 entries per response.**

  The obvious fix — keep one row per response — would have been a data-loss
  event: tool calls, file paths and thinking blocks are recorded per entry, and
  in a recent sample 92% of tool-use records sat on a non-first entry. So every
  row stays. Each response now elects one *usage carrier*; the others keep their
  tool and content data with their token columns zeroed and `usage_counted = 0`.
  A response whose entries straddle a collection checkpoint is handled at the
  store, not just in the parser, so an incremental collect cannot double-count
  a seam.

- **Two current models were priced from the wrong rate row.** Rate lookup was
  longest-prefix matching, and a point-release model id is a string prefix of
  its predecessor's. `claude-opus-4-7` matched the *retired* `claude-opus-4`
  row and was billed at $15 / $75 per MTok instead of $5 / $25 — **3×**, and on
  the machine this was found on, 34% of the reported lifetime total.
  `claude-fable-5-1` matched `claude-fable-5`, whose rates are identical in
  four of five cells; the fifth is cache hits — $1.00 against Fable 5.1's
  published $0.25 — and cache hits are 99.6% of an agentic session's input
  volume, so that one cell was **4×**.

  Adding the rows fixes today's instance; the class is fixed by refusing to
  inherit. A model id that resolves only by prefix to a *point-release*
  predecessor (`claude-opus-5-1` against `claude-opus-5`) is now priced as
  **unknown** and named in `status` and `diagnose` under *Unpriced models*,
  instead of silently taking the old row. Dated snapshots
  (`claude-haiku-4-5-20251001`) and the 1M-context tier (`claude-opus-5[1m]`,
  verified against Claude Code's own cost rollup and the live pricing page)
  still inherit, correctly. The same rule now applies to configured rate
  overrides, which had the identical hole.

  All rates were re-read from the pricing page on 2026-09-12. A code comment
  had predicted a Claude Sonnet 5 price increase for 2026-09-01 and told a
  future reader to apply it; the increase did not happen, the row stays at
  $2 / $10, and the comment is gone rather than acted on.

### What happens to history you already collected

Every row written before this release keeps its old, inflated numbers and is
marked `cost_basis = pre-dedupe`. Rows written from now on are `per-response`.
**Every surface that shows a cost total — CLI summary, spending report, session
list and detail, dashboard, and every MCP tool that returns a figure — now says
when its range includes pre-dedupe rows and by roughly how much they are
inflated.** The tool would rather show you a labelled wrong number than an
unlabelled one.

**You do not have to do anything.** New data is counted correctly from the
first collection after upgrading, and the two pricing corrections apply to
*all* history immediately — cost is computed from stored tokens at read time,
so every existing Opus 4.7 and Fable 5.1 row is repriced the moment 0.23.0
opens the database. The only thing that stays inflated without action is the
per-entry token count on rows collected before the upgrade, and those are
labelled wherever they appear.

If you want that history corrected too, run **`claude-stats repair dedupe`**
(`--dry-run` first to see what it would touch). It is optional, safe to skip,
and safe to run later. It writes a full backup of the database beside it
(`VACUUM INTO`, so the write-ahead log is included — the previous backup helper
copied only the main file and silently missed everything since the last
checkpoint), then re-parses every session whose transcript still exists and
relabels it. Nothing is deleted: the corrected rows have the same ids as the
old ones. Sessions whose transcript Claude Code has since cleaned up cannot be
repaired — on the development machine that was 90% of sessions — and stay
`pre-dedupe`, disclosed as such, indefinitely.

Cross-device sync now recomputes session totals from the merged message set
instead of taking the maximum of each device's counters. That mattered before
too, but it matters now: these counters *shrink* in this release, and a
maximum would have let one un-upgraded device pin the inflated figures on every
other device permanently.

### Added

- Six columns on `messages` (schema V23): `message_id`, `usage_counted`,
  `effort`, `speed`, `thinking_tokens`, `cost_basis`. `thinking_tokens` is
  NULL where the transcript predates the field — a third of history — rather
  than a fabricated 0. `effort` and `speed` are captured with no analytic
  behind them yet; `speed` in particular is **recorded but not priced** (only
  two of fast mode's five rates are published).
- `status` and `diagnose` list unpriced model ids and the tokens excluded from
  every total because of them.
- A `schema_version` that is *newer* than the running build is now left alone
  with a warning. It used to be stamped back down, which would have let an
  older extension or CLI on the same database re-run this release's migration
  over rows the repair had already corrected.

### Changed

- The dashboard's `HIGH_THINKING` flag means "more than half of this
  response's output was thinking". It used to mean "any thinking block was
  present", which was true of most messages. It never fires on a row whose
  `thinking_tokens` is NULL, so it is silent on pre-August history by design.
- The recap cache key is bumped; cached daily digests are recomputed on next
  use rather than served with pre-fix cost figures. Usage windows are repriced
  over all history once on first run.
- The parser streams its input instead of holding a whole transcript in
  memory. Transcripts approaching 1 GB exist and a full re-parse is now the
  documented remedy, so this moved from nice-to-have to necessary.

The analysis behind this release, including the two review passes that
reshaped it and three errors they found in the analysis itself, is in
`doc/analysis/cost-correctness-2026-09/`.

## 0.22.4 — 2026-09-06

### Security

- **All seven dependency advisories in the shipped trees are resolved.** GitHub
  reported seven open advisories against this repository — every one of them in
  code that actually ships — and all seven are now on fixed versions.

  In the VSIX: `sharp` 0.34.5 → 0.35.4, clearing four inherited libvips decoder
  CVEs, and `adm-zip` 0.5.18 → 0.6.0, clearing a crafted-ZIP allocation flaw.
  Neither could be fixed by a version bump, because `@huggingface/transformers`
  is at its latest release and still pins the vulnerable ranges — and its
  `onnxruntime-node` pin is *exact*, so raising ours would have nested a second
  copy and shipped two sets of native binaries. Both are therefore taken as
  `overrides`, which leaves the dependency graph's shape intact; the build's
  single-`onnxruntime-node` assertion still passes and both packages were
  checked to load in the installed tree.

  In the CLI: `fast-uri` 3.1.5 → 3.1.7, clearing four of the seven advisories
  on its own, and `qs` 6.15.3 → 6.16.0 for a prototype-pollution advisory.
  `fast-uri` is the one that is genuinely on an executed path — `ajv` uses it
  while validating MCP tool schemas — so it is a real fix rather than a report
  cleared.

  `doc/user-doc/known-advisories.md` records the reasoning for each fix, plus a
  correction to the previous review, which had recorded the wrong shipped
  `onnxruntime-node` version. A separate dev-only advisory remains open there;
  it ships in no artifact, has no upstream fix, and is visible only to
  `npm audit` because the vulnerable copy is bundled inside a dependency's own
  tarball.

  No user-visible behaviour changes in this release.

## 0.22.3 — 2026-09-06

### Fixed

- **Status-bar items no longer show a raw translation key on activation.** The
  team-sync chip could read `extension:sync.status.disconnectedText` instead of
  `Sync Off`. Both status-bar items are built in the same tick that starts the
  async translation load, so their first paint used a passthrough that returns
  the key; the token/cost item recovered on its first collection, but nothing
  repainted the sync chip until its status happened to change. Both now relabel
  the moment translations land, and the cost item keeps real numbers if they
  arrived first.
- **The extension namespace is actually translated in every locale.** About
  130 strings per locale — the backup, sync, archive, organisation, device-sync
  and notification surfaces — had been stubbed into `de`, `es`, `fr`, `ja`,
  `pl`, `pt-BR`, `ru`, `uk` and `zh-CN` as verbatim English and never filled.
  The locale parity check compared keys, placeholders and codicons but never
  values, so every locale reported clean. It now also fails when a locale gains
  values identical to English, against a committed baseline, so this class of
  gap cannot reopen silently.

## 0.22.2 — 2026-08-17

### Changed

- **The per-ticket cost UI is now opt-in, and off by default.** The Tickets
  table (0.22.0) surfaced a problem the design docs had predicted: a session
  linked to several ticket keys shows its full cost under every key — correct
  per row and disclosed in a footnote, but as a table it reads as spend that
  never happened, and on a real store the rows can sum to several times the
  window's actual total. Measuring where the attributed dollars actually come
  from made it worse: the large majority rest on prompt-text mentions, the
  weakest evidence tier — a pasted backlog list reads as a dozen attributions —
  and the confidence tiers themselves are uncalibrated until enough links have
  been explicitly confirmed or corrected. Figures with those properties should
  not be a default surface, so the dashboard's ticket surfaces — the cost
  table, the link/negate card, the Insights Q2 coverage figure, the ticket
  filter and the Settings allowlist field — are hidden until
  [`tickets.showUi: true`](../doc/user-doc/commands.md#tickets) is set. The Q2
  card says the surface is hidden pending validation and names the setting,
  never "no spend attributed yet" — that would be false over a store that
  holds links. Everything that carries its evidence with it is unaffected and
  keeps working: extraction (links keep accumulating, so calibration evidence
  still builds while the UI is hidden), `report --ticket`, the
  `get_cost_per_ticket` MCP tool and the justification pack. Teams whose
  branch-per-ticket workflow gives the table genuinely high-confidence rows
  can opt back in with one config line.

## 0.22.1 — 2026-08-15

### Fixed

- **Card text is readable again under a light VS Code theme.** The design
  tokens the cards paint with were declared as `var(--vscode-<name>,
  <dark fallback>)`, on the theory that a card would then follow the editor's
  theme. It cannot: the page around it is unconditionally dark — `renderDashboard`
  hardcodes the body's `#1a1a2e`, the card background's `#16213e` and every
  muted label — and both hosts, the served dashboard and the webview, render
  that same HTML. So under a light theme (`Light Modern` resolves
  `--vscode-foreground` to `#3b3b3b`) the chrome stayed dark while the text
  turned dark with it, and the Tickets table's coverage headline, confidence
  caveat, column headers, evidence-source cells and session drill-downs went
  dark-on-dark, with tier badges on a near-white background. The tokens are now
  literal values from the dashboard's own palette, so a card is as dark as the
  page it sits in. Muted text is lighter than it was even on a dark theme
  (`#a0a8bd`, not `#888`): card labels run 0.65–0.72rem, where the old value sat
  exactly on the WCAG AA contrast line. This affects every card the dashboard
  draws — Insights, reconciliation, Tickets — not just the one where it was
  noticed. Real light-theme support would mean switching these tokens *and* the
  template's hardcoded colours together, as one page-level choice; the token
  block now records that.

## 0.22.0 — 2026-08-11

### Added

- **The dashboard's Tickets & Value view now lists tickets.** It grouped only
  the Projects and Classify sections, so a reader who opened the view its label
  invites them to open saw per-project charts and no ticket anywhere on screen —
  the per-ticket figures existed solely behind the `get_cost_per_ticket` MCP tool
  and `report --ticket <KEY>`, which drills into one key at a time, so not even
  the CLI had a whole-window table. A new **Tickets** section renders first in
  that view: the coverage header (`$X of $Y attributed (Z%)`) with the same
  confidence caveat the CLI and MCP tool phrase, then one row per ticket key
  with its cost, session count, confidence tier and which evidence sources
  matched, each row expanding into the contributing sessions with the matched
  branch name or commit subject. Rows are capped at the 25 costliest and each
  drill-down at 10 sessions; both caps state what they dropped, and the omitted
  rows report their summed cost, so the table can never be misread as the whole
  bill. The section is unconditional, like Insights: a per-ticket table that
  disappeared when nothing was attributed would hide the coverage figure and the
  enablement copy from precisely the reader who has not configured attribution
  yet. The link/negate correction card moves here from the Insights panel so it
  sits beside the evidence it corrects; Insights keeps the coverage figure on
  its Q2 card and its "see evidence" link now lands on the table. See
  [output-guide.md](../doc/user-doc/output-guide.md#navigation).

- **Ticket project keys are settable in the GUI.** `tickets.projectKeys` is the
  allowlist that decides whether an attribution can reach `high` confidence at
  all — and until now the only way to set it was hand-editing
  `~/.claude-stats/config.json`, so the reader most likely to notice a table full
  of `low`-confidence rows had no route from the symptom to the fix. The Settings
  tab now has a **Ticket project keys** field, and the Tickets table links to it
  whenever it has a row below `high` (and stops offering the link once every row
  is `high`). Entries are upper-cased and de-duplicated by the same validator
  every write path uses, and anything refused is **named back** rather than
  silently dropped — a full issue id stays one token so `PROJ-123` is reported
  verbatim instead of being half-saved as `PROJ` plus a `123` nobody typed.
  Emptying the field clears the allowlist (a real mode: extraction still runs,
  capped at medium) rather than keeping the previous value. The field states both
  of its limits on screen: the setting applies to sessions collected afterwards,
  and applying it to what is already stored is a separate, explicit step (below).
  See [commands.md](../doc/user-doc/commands.md#tickets).

- **`claude-stats repair ticket-links`, and Preview / Re-extract buttons beside
  the project-keys field** — apply the allowlist to sessions already collected.
  Extraction runs once per session at `collect` time and only ever *adds* rows,
  so a changed allowlist moved nothing that was already recorded: rejected keys
  stayed attributed and branch matches stayed capped at `medium`. Neither
  `collect` nor `backfill` fixed that, because neither one *removes* a link. The
  repair drops every automatic link and re-derives it under the current keys —
  and **keeps every manual link and negation**, on the principle that an
  automatic link is derived (recomputable from branch, commits and prompt text at
  any time) while a manual one is testimony that nothing in the data can
  reproduce; the delete is scoped to `source != 'tag'` in one place. A real run
  backs the database up first and applies everything in one transaction, with
  every `git log` hoisted out of that transaction so a background `collect` never
  meets a locked database. `--dry-run` (and the **Preview** button) runs the pass
  and rolls it back, so the preview's numbers are the run's numbers rather than a
  second implementation's guess — worth using before the first run, since a bulk
  pass re-scans sessions collected before extraction existed and, with no
  allowlist configured, can attribute considerably *more* keys than are in the
  store today. Reported either way: sessions re-scanned, links removed,
  re-derived, manual links preserved, and the distinct-key count before → after.
  The bulk pass also fixes subagent inheritance, which depends on the parent
  being processed first and is a coin flip under `collect`'s file order. Both
  buttons act on the allowlist as *stored*, so they refuse to run while the field
  holds unsaved edits — editing the keys and pressing Re-extract would otherwise
  rebuild every link under the previous list and report a confident summary of a
  run nobody asked for. See
  [commands.md](../doc/user-doc/commands.md#repair-ticket-links).

### Fixed

- **Brazilian Portuguese and Simplified Chinese now resolve from the
  environment.** Locale detection read only the primary subtag, and `pt`/`zh`
  are not themselves bundle codes — so `LANG=pt_BR.UTF-8` and
  `LANG=zh_CN.UTF-8` fell back to English, making the two regional
  translations that ship the two a CLI user could not reach without passing
  `--locale` explicitly. Tag resolution now lives in one shared
  `normalizeLocale` (`packages/core/src/i18n.ts`) used by the CLI's `--locale`
  option, the CLI's environment detection, and the extension's
  `vscode.env.language` — replacing a hand-rolled mapping that existed only on
  the extension side, so the three surfaces can no longer disagree about what a
  tag means. It accepts the POSIX (`pt_BR.UTF-8`) and BCP 47 (`pt-br`) forms in
  any casing, and resolves a language whose only bundle is regional (`zh`,
  `zh_TW` → `zh-CN`) rather than dropping to English. Unrecognised input still
  falls back to English. See
  [commands.md](../doc/user-doc/commands.md#language-and-locale).

## 0.21.0 — 2026-08-10

### Added

- **`claude-stats context`** (and the equivalent `get_context_carry` MCP
  tool): how much of the bill is carrying context forward, and where does it
  concentrate? Reports context-size bands, tokens carried above a set of
  caps, reset (compaction) cycles and their sawtooth shape, and the
  session-start "prelude" every fresh session repays across the window — the
  same billed context every request already pays for (input + cache-read +
  cache-creation tokens), not a new measurement. Answers the same question as
  Claude Code's own `/context`, but over time across a window rather than at
  a single instant. Every estimate carries its own honesty caveat on the same
  line it renders: the distinct-content and amplification figures are stated
  as biased in *both* directions at once, never as "at most"/"at least"; the
  carry-cost and above-cap dollar figures are labelled a lower bound (priced
  at the cache-read rate, the cheapest form the cost can take — a carried
  token is periodically re-written at 1.25–2× that rate); and a reset count
  under 3 renders as "not enough data," never an averaged sawtooth. The MCP
  tool omits `concentration`, `preludeByProject`, and `turns` entirely, and
  strips session ids from `resets`/`cycles` — the CLI and local dashboard may
  render the full breakdown. See
  [commands.md](../doc/user-doc/commands.md#context).
- **A cost-and-controlling clause on the dashboard's cost answer**: what
  share of spend is a cache read, carrying forward context that was already
  there. Framed with its counterfactual on the same line — a cache read is
  already the *cheapest* form this cost can take (a tenth of a fresh input
  token), so the clause reads "the lever is carrying less, not caching less;
  what carrying less costs in rework is not measured here," never a bare
  percentage that could be misread as free money left on the table.
- **A context-carry evidence block on the Spending tab**: the size-band
  table, the sawtooth (reset floor/peak/cycle length), and tokens carried
  above each configured cap, each with its own lower-bound caveat attached.
  Renders only alongside the existing Spending section.
- **A per-project step-change alert**: fires when a project's session-start
  ("prelude") context has shifted to a sustained new level — at least 5
  sessions on each side of the shift, at least a 25% jump, never a single
  session (the largest first-request context observed while building this
  was a legitimately *resumed* session, not evidence of drift). Names only
  the shortened project label (its last two path segments), never the
  absolute project path.

### Changed

- **The `context-bloat` hygiene detector was rewritten from a context-LEVEL
  rule to a context-INCREMENT rule — a behaviour change that moves a number
  you may have been tracking.** The detector kept its id (`context-bloat`,
  so existing suppressions still apply) and its 3-occurrence precision
  guard, but it used to fire on how much context a turn carried in total; it
  now fires on how much a turn *added* to that context in one step, ignoring
  the increment immediately preceding a reset (a compaction drop, never
  growth) and attributing the addition to the tool call that produced it
  when one preceded it. On the workload this was measured against, that
  narrowed the detector from firing on about half of all sessions to firing
  on roughly one in sixteen — the same shape of finding, on far fewer
  sessions, because a session can legitimately run with a large context the
  whole time without ever adding a large chunk in one turn. `estimatedWaste`
  is also repriced onto the same carry-cost basis the new `context` command
  uses, rather than the flagged turn's own full cost (most of which was
  history the turn did not add) — so the hygiene ratio this detector feeds
  into steps down sharply too, with no other change to the underlying spend.
  See [faq.md](../doc/user-doc/faq.md#why-does-context-bloat-report-something-different-now).

- **Cache-write cost pricing basis corrected — reported cost goes up for any
  workload using the 1-hour ephemeral cache TTL.** Cache-write tokens
  recorded at the 1-hour TTL are now priced at their real rate (2× the input
  rate) instead of the 5-minute TTL's 1.25× rate every cache write was priced
  at before, regardless of which TTL actually wrote it. This is a
  pricing-basis correction, not new spend or a behaviour change — historical
  figures for past windows move too. The correction has reached the headline
  cost, every date-bounded/filtered breakdown, the efficiency-hygiene digest,
  per-session and per-ticket cost, and the constraint-impact comparison. It
  has **not** yet reached several per-message cost breakdowns (`spending`,
  cost alerts, `recap`'s per-task costing, the dashboard's expensive-prompts
  card, the model-efficiency tier comparison, `get_session_detail`'s
  per-message figures), the fully-unfiltered "all time" dashboard/report fast
  path, or the org/team sync plane — see
  [faq.md](../doc/user-doc/faq.md#why-did-my-cost-figures-go-up) for the full
  list and why the team-plane gap doesn't close with a follow-up patch. The
  existing `get_stats`, `get_efficiency_hints`, `get_cost_per_task`, and
  `get_cost_per_ticket` MCP tool descriptions now state this basis change
  wherever the figure surfaces to an agent.

### Added

- **`claude-stats ttl-fit`** (and the equivalent `get_cache_ttl_fit` MCP
  tool): is this workload cheaper on the 5-minute or the 1-hour cache TTL?
  Reports the idle-gap distribution between messages, cache-write volume by
  origin, and a per-model net-cost comparison between the two TTLs, always
  shown beside the margin that decided the verdict — and labelled a
  projection, not a measurement, whenever the recommended TTL is not the one
  the window was actually recorded at. See
  [commands.md](../doc/user-doc/commands.md#ttl-fit).
- **The dashboard's setup card and Plan & Policy tab** now surface this same
  cache-TTL fit: a one-line recommendation on the Insights tab's "Is the
  setup right?" card when switching would help, and the full evidence
  (gap histogram, write origin, per-model breakdown, and margin) on the
  Plan & Policy tab. See
  [output-guide.md](../doc/user-doc/output-guide.md#cache-ttl-fit-evidence-block-plan-tab).
- A dashboard alert fires when the fit recommends switching away from the
  TTL the window was actually recorded at, by a margin the fit itself has
  already confirmed clears its own thresholds.
- **A recommendation for `/autocompact`'s window size**, on `claude-stats
  context` (and `--json`), on the equivalent `get_context_carry` MCP tool,
  and as a row on the dashboard setup card beside the existing cache-TTL
  recommendation. This is **not** the largest possible saving — a smaller
  window carries less context, but resets more often, and resetting costs
  a compaction while carrying costs cache reads; on any real workload the
  arithmetic optimum sits at the smallest settable window (100K), which
  is arithmetically right and practically useless. The tool instead
  simulates each candidate window against your own recorded conversation
  shape and returns a **range**, defaulting to its conservative end — the
  largest window that still keeps most of the aggressive end's saving.
  Every dollar figure is labelled an upper bound on the realisable saving
  (it assumes the same work gets done with less context in front of the
  model; what re-deriving dropped context would cost is not measured) and
  is simultaneously computed against a lower-bound cost baseline — both
  caveats render on the same line as any dollar figure, never one alone.
  The tool cannot see your current `autoCompactWindow` setting (transcripts
  record context sizes, not configuration) and cannot detect Claude Code's
  own clamp of that window to the model's context window, so no surface
  claims either. `/autocompact auto` — a revert to the model-tuned window,
  never framed as "disable compaction" — may be mentioned as an option.
  **The reset count in this block will not match the reset count the same
  screen shows just above it**, whenever the recommendation reaches down to
  a window that would otherwise report "not enough data": below 150K
  observed context, the standard reset detector stops firing, so this
  block runs its own simulation at a floor computed from your own recorded
  context sizes instead, purely to keep the fit from degrading to
  "insufficient data" the moment it succeeds at recommending a smaller
  window. Every surface showing both blocks states the two floors so the
  mismatch is self-explanatory rather than silently inconsistent. See
  [commands.md](../doc/user-doc/commands.md#context) and
  [doc/analysis/autocompact-window-fit/](../doc/analysis/autocompact-window-fit/README.md).

## 0.20.0 — 2026-08-10

### Added

- **The justification pack's `hygiene`, `constraint` and `calibration`
  sections now carry real figures.** All three were accepted by `--sections`
  but rendered an "engine not wired" block. Each is minimized before it enters
  the document: hygiene reports a per-detector count and cost and never the
  findings themselves (the session ids behind them are structurally incapable
  of reaching the pack), constraint drops the local-only detail on a policy
  event, and calibration quotes the same caveat sentence the dashboard shows.
  Two of the three deliberately span a wider window than the pack's month and
  say so where they render — a month either side of a policy boundary rarely
  clears the per-class session floor.
- **The cost card's trend arrow.** It compares against the window of equal
  length immediately preceding, under your current filters. See
  [output-guide.md](../doc/user-doc/output-guide.md#insights-tab) for why not
  the same calendar period.

### Changed

- **The dashboard's recommendation panel is localized** in all ten languages,
  including its two section headings. It was the last hardcoded English on the
  default view.
- **Dependency majors:** commander 12 → 15, vite 6 → 8 (with
  `@vitejs/plugin-react` 4 → 6, which requires it), and
  `@testing-library/jest-dom` 6 → 7. The frontend stays on React 18 and
  Tailwind 3 for now — `@tremor/react` v3 peer-requires React 18 and its class
  names are scanned by a Tailwind 3 config, so those two majors move together
  with a Tremor migration or not at all.

### Fixed

- **Four MCP tools answered `i18n not initialized` instead of answering.**
  `get_calibration` failed on every call; `get_cost_per_ticket`,
  `get_efficiency_hints` and `generate_justification_pack` failed whenever they
  took a zero-cost branch. Translation was only ever initialized by the CLI
  builder, and neither route into the MCP server passes through it:
  `claude-stats mcp` short-circuits before the CLI is built precisely so
  nothing writes to stdout ahead of the JSON-RPC channel, and the VS Code
  extension launches a bundle whose entry point *is* the server. The server now
  initializes translation itself, and leaves an already-initialized one alone so
  an explicit `--locale` survives. Covered by a test that drives the real
  binary over stdio — the defect lives in process startup, so nothing running
  in-process could observe it.
- **`claude-stats dashboard` emitted invalid JSON.** i18next 26 prints a
  promotional banner through `console.info` on startup, and `console.info`
  writes to stdout — which this CLI uses as a protocol channel: `dashboard`
  and `export` emit JSON/CSV there and `mcp` speaks JSON-RPC over it. Anything
  piping `dashboard` into `jq` got a parse error. The banner is now off, and a
  test runs the real binary and parses its stdout so the class of bug cannot
  come back unnoticed.
- Durations under 30 seconds rendered as "0 dev-minutes", and 0.999 hours
  rendered as "60 dev-minutes" one rounding step away from "1.0 dev-hours".
- The tokens-per-call figure in the MCP-server recommendation followed the
  *machine's* locale for its thousands separators, so the same report could
  not be compared across two machines.

## 0.19.0 — 2026-08-08

### Added — The Insight Suite: ticket attribution, self-audit, calibration, and the justification pack

The dashboard's **Insights tab is now the default landing tab.** It answers
five questions in plain sentences — what did AI cost, what did it buy, was it
efficient, is the setup right, what should change — instead of opening on raw
token mechanics. See [output-guide.md](../doc/user-doc/output-guide.md#insights-tab).

- **Ticket attribution** (`claude-stats ticket`, `report --ticket`,
  `get_cost_per_ticket`). Cost attributed to work-item keys (e.g. `PROJ-123`)
  from locally observed evidence — git branch names, commit subjects, and
  prompt-text mentions. No tracker API is called. Every figure carries a
  confidence tier and a coverage denominator; nothing claims 100%
  attribution without checking it. Configure `tickets.projectKeys` to raise
  precision to `high` confidence.
- **Six efficiency-hygiene detectors** (`get_efficiency_hints`): cache churn,
  retry loops, abandoned spend, context bloat, re-entry burn, and a
  tier-mismatch check. Self-audit only — nothing here ranks developers, and
  nothing leaves the machine.
- **A task classifier** (`claude-stats task-class`) labels sessions into fine
  and coarse task classes, versioned so a rule change reclassifies only the
  affected sessions.
- **A constraint-impact engine** (`claude-stats constraint-impact`,
  `get_constraint_impact`) measures what a *declared* policy boundary
  (`config.policyEvents`) — a budget cap, a model-tier removal, a quota
  change — actually cost or saved, per task class, on both sides. Never
  infers a boundary from the data.
- **Outcome calibration** (`get_calibration`) reports whether ticket
  attribution's and task-outcome's confidence tiers have ever agreed with
  your own corrections — an agreement rate on the reviewed subset, explicitly
  not accuracy, and "uncalibrated" below a minimum sample of 30.
- **Invoice reconciliation** (`config.reconciliation`, `pack --invoice-csv`)
  compares the local estimate against an imported invoice total and can
  conclude the estimate is wrong — that's the point.
- **The justification pack** (`claude-stats pack`,
  `generate_justification_pack`) writes a self-contained HTML + CSV bundle
  for one month — the first artifact in this project designed to leave the
  machine. It runs the stricter org-plane redaction (no prompt text, file
  paths, or session ids), not the looser local rules. See "The Justification
  Pack: A Third Egress Path" in
  [05-privacy-security.md](../doc/analysis/05-privacy-security.md).
- **`claude-stats recap correct ticket`** assigns a ticket key to a whole
  clustered recap item at once, linking every session it covers.

### Changed — What's now stored locally

Ticket keys extracted from prompt text are persisted in a new `ticket_links`
table; a per-message git branch is now stored (`messages.git_branch`,
alongside the existing session-level branch); sessions carry a task
classification (`session_task_class`); and structured API-error/retry events
are persisted (`api_error_events`). All of this stays local-only, same as the
rest of the database, with the single exception of the justification pack
above. See [05-privacy-security.md](../doc/analysis/05-privacy-security.md)
for the full accounting.

## 0.18.1 — 2026-07-25

### Fixed — Token, prompt and cost figures are now correct per period

Several defects made the dashboard's numbers wrong, in some cases by orders of magnitude. If your figures move sharply after this upgrade, they were wrong before.

- **A dashboard could show "0 sessions" beside a non-zero cost.** Both session upserts overwrote a session's `last_timestamp` with `NULL` whenever a parse chunk contained no timestamped entry (SQLite's scalar `max()` returns `NULL` if any argument is `NULL`). 45% of stored sessions were affected. Those sessions then dropped out of every period view while their messages still counted toward the headline cost. The stored values are repaired on upgrade, and period membership no longer depends on that cached column.

- **Session token counters were inflated up to 14x.** Counters were *added* on each incremental parse with nothing making that idempotent, so two collectors (the extension, the MCP server, the CLI — which can run at once) each added the same work, permanently. They are now recomputed from the per-message data, which is keyed by message id and therefore immune. One real session had 73.5M output tokens recorded against 5.1M actually sent.

- **A session's whole history was charged to one day.** Period token totals summed session *lifetime* columns, and the per-day/per-hour charts attributed a session's entire total to the day and hour it *started*. A week-long session put 7.1 billion cache-read tokens into a single day. Every token, prompt and cost figure is now attributed to when the work was actually sent, so `byDay`, `byHour`, `byProject` and `byAccount` each sum exactly to the headline.

- **"Prompts" counted tool results.** Tool results arrive as user messages, so every tool call counted as a prompt — one session reported 227 prompts for about 4 real ones. Prompts now count genuine user turns, within the selected period. Sessions whose transcripts Claude Code has already deleted keep an approximate historical count (recovered from stored prompt text, ~68% accurate); ongoing sessions are exact.

- **Replayed messages could zero out real usage.** Transcripts replay earlier turns verbatim on resume and compaction, and the replayed copies carry an empty usage block. Last-write-wins let those overwrite genuinely billed usage; an empty usage block is now treated as carrying no information.

- **`includeCI=false` now applies to cost too.** It narrowed the session list but not the per-message totals, so cost kept including CI work that the session count had already excluded.

## 0.18.0 — 2026-07-22

### Added — Per-account token-level breakdown in MCP tools

The MCP tools `get_stats`, `list_projects`, `list_sessions`, and `get_cost_per_task` now accept an optional `account` filter (UUID, full or prefix-matched) for querying usage by account.

- `planUtilization.byAccount[]` now carries the full token breakdown: `inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheCreationTokens`, plus a `byModel` split matching the top-level model breakdown.
- `list_sessions` rows now include `accountUuid` for each session, allowing filtering and grouping by account programmatically.

### Fixed — Session aggregates now reconcile with headline totals

Session-scoped aggregates (`byAccount`, `byProject`, `byDay`, session counts, and velocity) now align with the headline cost. **You may see higher session counts and cost-per-project figures; here's why:**

- **Sessions now include CI/non-interactive and source-deleted** — they were silently excluded before, but they are real API usage and the headline cost already counted them. Restoring them brings the session-scoped view into agreement with the cost bottom line.
- **Per-account cost and tokens are computed the same way as the headline total** — grouped from the per-message data over your date range — so the per-account and per-model breakdowns sum exactly to the headline, even for sessions with incomplete timestamp metadata that the old session-based grouping under-counted.
- **`period:"all"` may shift ~1%** due to orphan messages in the hourly rollup that session aggregates cannot address.

See the MCP tool descriptions for the reconciliation guarantee.

## 0.17.2 — 2026-07-10

### Added — Account linking for team sync

Team sync is now completable end-to-end. **Connect to Team Sync** guides you
through picking which local accounts to share (a multi-select, re-runnable via
the new **Claude Stats: Link Accounts to Share…** command). Only the accounts
you pick are shared, each under a one-way salted handle — raw account IDs never
leave your machine. Previously there was no way to link accounts, so every sync
reported "No linked accounts".

### Fixed

- **Connect** now completes the full setup: it generates the per-user salt and
  preserves it (and your linked accounts) across reconnects. It previously wrote
  neither, and its config write clobbered anything the CLI had set up — leaving
  sync permanently un-completable.
- **Connect** now reads the backend's discovery document with the correct keys
  (`appsyncEndpoint` / `cognitoUserPoolId` / `cognitoClientId`); the old inline
  parser used the wrong field names and would fail against a real backend.

## 0.17.1 — 2026-07-10

### Added — Team sync commands

The optional **team sync** feature (aggregate-only usage sharing to a shared
Claude Stats backend) is now reachable from the Command Palette: **Connect to
Team Sync…**, **Sync Now**, **Disconnect from Team Sync**, and **Open Team
Dashboard**, plus a click-to-sync cloud item in the status bar and the
`claude-stats.backendUrl` / `claude-stats.autoSync` settings. The feature
existed in the codebase but was never wired into the extension.

### Fixed

- The extension's cloud sync issued a `syncSessions` mutation that no longer
  exists in the backend schema and built a per-session payload the aggregate-only
  org plane rejects. Sync now goes through the same minimized-aggregate path as
  the CLI (`claude-stats sync`) — per-day totals only, never per-session or
  prompt data.

## 0.17.0 — 2026-07-07

### Added — Backup & Sync on the dashboard Settings tab

Backup and cross-device sync can now be set up, inspected, and turned off from
the dashboard itself — in the VS Code panel *and* the locally served dashboard
(`claude-stats serve`). Previously the Command Palette wizard was the only way
to configure it.

- **Guided setup in the Settings tab.** Detected cloud folders (Dropbox, iCloud
  Drive, Google Drive, OneDrive) are offered one-click, or point it at any
  folder. The encrypted-vs-plaintext choice carries the same plain-spoken
  warning copy as the wizard; encrypted setup shows the recovery key once, with
  copy-to-clipboard and an explicit "I've saved my recovery key" confirmation.
- **One-paste second device, now in the GUI.** A folder that already contains a
  backup is flagged, and pasting the recovery key connects the device — a wrong
  key fails cleanly, never silently.
- **Status at a glance.** Folder, encryption mode, and last backup write; a
  standing reminder appears until the recovery key is confirmed as saved.
  Turning backup off leaves the backup folder and your other devices untouched.

### Fixed

- A recovery-key confirmation no longer survives turning backup off or a fresh
  encrypted setup — a stale confirmation could suppress the save-your-key
  reminder for a brand-new key.
- The Marketplace description and README now correctly say **local by
  default** with opt-in, end-to-end-encrypted backup — the previous blanket
  "nothing leaves your machine" wording predated the backup feature.

## 0.16.0 — 2026-07-05

### Added — Optional end-to-end-encrypted backup & cross-device sync

claude-stats can now back up your stats and sync them across machines — **opt-in,
and end-to-end encrypted by default.** Run **Claude Stats: Set Up Backup & Sync…**
from the Command Palette (or take the one-time nudge on activation).

- **No new account, no server.** Your stats are written as per-device shards into
  a folder your existing cloud app (Dropbox, iCloud Drive, Google Drive,
  OneDrive, …) already syncs. Backup and sync are the same mechanism; every device
  merges the others' shards, conflict-free.
- **Encrypted by default for third-party folders.** Data is sealed on your device
  before it leaves; your cloud provider only ever stores opaque bytes — even
  project and session names in the file index are encrypted. Plaintext is offered
  as an explicit, warned opt-out.
- **Recovery key.** Encrypted setup generates a recovery key that is the only way
  back into your backup — zero-knowledge, never uploaded. Losing it *and* all your
  devices means the backup is unrecoverable; the UX states this plainly.
- **Second device in one paste.** A new machine that sees the same folder offers
  "Enter recovery key"; paste it once and the device enrolls itself and joins the
  sync group. A wrong key fails cleanly, never silently.
- **Delete All Stored Data.** A new command removes local data (and, optionally,
  this device's cloud copy), honestly noting that your other devices keep their
  own copies. The CLI gains `claude-stats purge` (a dry run by default).

Your personal backup is separate from any team/organization dashboard, which only
ever sees aggregate totals — never your prompts or transcripts. See the new
[Backup, Sync & Privacy guide](https://github.com/de-otio/claude-stats/blob/master/doc/user-doc/backup-and-sync.md).

### Added — Per-subscription fee-share charts (Projects tab)

In addition to the overall "subscription fee by project" chart, the Projects tab
now shows one chart per subscription, breaking down what share of *that*
subscription's monthly fee each project accounts for.

### Fixed — Dashboard display glitches

- Task labels in the overuse chart no longer show raw HTML entities
  (`&lt;`/`&gt;`) — they render as the intended `<…>` text.
- Accounts other than the currently-signed-in one now show their email address
  instead of a truncated internal UUID.
- Harness `<task-notification>` system blocks are stripped from captured prompt
  text, so they no longer inflate cost-per-task counts.

## 0.15.0 — 2026-07-04

### Added — License advisor: plan recommendations grounded in real usage

The dashboard and MCP tools can now answer "which Claude plan should we buy?"
— Team vs. Enterprise, seat-tier mix, how many seats — from measured usage
instead of guesswork.

- **Enterprise-aware plan classification.** The dashboard's Plan tab gains a
  usage-intensity card (light / typical / power, against Anthropic's published
  benchmarks), and the recommended-plan logic now recognizes usage beyond the
  top consumer tier as Enterprise-scale rather than silently capping out.
- **New MCP tools.** `get_account_info` (current seat/billing/org fields —
  never a raw email), `get_plan_mechanics_reference` (a dated, sourced snapshot
  of how Claude plans are sold, with a staleness warning and a nudge to verify
  live pricing), and `size_seats` (pure seat-and-cost scenario projection that
  surfaces the decision, never makes it). `get_stats` now also returns the
  plan-advice block it already computed.
- **New `plan-advisor` CLI command.** `claude-stats plan-advisor --headcount N
  --technical-fraction P` prints a seat-sizing scenario table with cost
  projections, Team-ceiling checks, and the compliance / spend-limit / timing
  questions a buyer must decide — localized across all supported languages.
- A `license-advisor` skill ties these together into a guided, sourced
  recommendation workflow.

## 0.14.0 — 2026-07-04

### Removed — The "Models" tab

The dashboard's "Models" tab (tokens-by-model and stop-reasons charts) has
been removed — it wasn't earning its place. The same per-model breakdown is
still available through the `dashboard` command's JSON output and the MCP
tools, and the tab can come back if it turns out to be missed.

### Changed — Auto-refresh interval is now configurable, with a 60-second floor

0.12.1 bumped the dashboard's fixed auto-refresh interval from 30 seconds to
2 minutes, with no way to change it. It's now a Settings tab field, and every
path that sets it — the Settings form and a hand-edited `?refresh=` URL
parameter alike — is floored to 60 seconds, so the dashboard can no longer be
made to refresh more than once a minute.

## 0.13.1 — 2026-07-03

### Fixed — Project paths and costs could be silently wrong for hyphenated directory names

Any project whose folder name contains a hyphen (e.g. `claude-stats`,
`dot-atrium`) could have its sessions and cost split across a real project
and one or more phantom sub-paths, and lose its git remote attribution
entirely. Project paths are now read from each session's own recorded
working directory instead of being guessed from the encoded folder name.
A new `claude-stats repair project-paths` command (supports `--dry-run`)
fixes already-collected sessions; it backs up the database before making
any change.

### Fixed — Claude Sonnet 5 and Opus 4.8 costs could be missing or inconsistent

`list_sessions` and `get_session_detail` could disagree on a session's
cost, and Sonnet 5 sessions could show as `$0 / unknown` depending on which
MCP tool was called. Both now price consistently from the same per-message
model data, and the MCP server now loads pricing correctly at startup.

### Fixed — A few smaller MCP reporting-accuracy issues

`get_status`'s session count no longer includes sessions whose source file
has been deleted, matching every other reporting query. `get_cost_per_task`
no longer surfaces an empty placeholder row for Claude Code's internal
"synthetic" message marker.

## 0.13.0 — 2026-07-03

### Added — Custom date ranges everywhere, not just day/week/month/all

Every surface — the CLI, the MCP tools, the web dashboard, and this
extension — now accepts an arbitrary start/end date range alongside the
existing presets. Pass `--since`/`--until` on the CLI, `since`/`until` to
any MCP tool that takes a `period`, or pick two dates in the dashboard
toolbar; a custom range takes precedence over a simultaneously-set preset,
and every existing view (summary, trend, cost-per-task, energy/CO2)
respects it.

### Fixed — Wrong calendar day at month/year boundaries in local time

A date-boundary calculation shared by daily recap, cost-per-task, and (now)
custom date ranges could land on the wrong calendar day for the 1st or
last day of a month in some timezones, and produced a negative-length
window for December 31 and February 28. Corrected for every caller.

### Improved — More UI strings translated across all 9 supported languages

A batch of previously English-only strings (in the CLI, the dashboard,
and this extension) now has real translations in German, Spanish, French,
Japanese, Polish, Brazilian Portuguese, Russian, Ukrainian, and Simplified
Chinese.

## 0.12.2 — 2026-07-02

### Fixed — Dashboard could fail to load entirely in some languages

A translated string embedded in the dashboard's script was not escaped
before being inserted into a JavaScript string literal. Any translation
containing an apostrophe broke the whole script, silently disabling every
chart and every interactive feature on the page. This is now fixed for all
languages.

### Changed — Subscription Fee by Project is now a pie chart

Each currency's fee breakdown now renders as a pie chart, with unattributed
("idle") subscription pools folded into a single slice, alongside the
existing per-project dollar and percentage breakdown.

### Added — Guidance for accounts missing an email or plan

The Settings and Classify tabs now explain, inline, why an account might
show without its email or plan, and how logging in as that account once
resolves it. Settings also now notes that new accounts appear automatically
once used with Claude Code — there's no need to add one manually.

### Changed — Monthly fee pre-fills with the plan's default price

Selecting a plan type in Settings now pre-fills the monthly fee with that
plan's default price, converted to whichever currency is selected — still
fully editable.

## 0.12.1 — 2026-07-01

### Fixed — Non-active accounts showed a truncated ID instead of an email

On the **Settings** and **Classify** tabs, only the currently logged-in account
showed its email address — every other known account fell back to a truncated
account ID, even after you'd been logged in with it before. The dashboard now
remembers the email of any account it has previously seen locally, so
switching accounts no longer blanks out a label you already had.

### Changed — Auto-refresh interval increased

The dashboard's auto-refresh (browser mode) reloaded every 30 seconds by
default, which was more often than needed for a stats view. It now defaults
to every 2 minutes.

## 0.12.0 — 2026-07-01

### Added — Attribute a project's cost to the subscription that owns it

Building on per-account attribution, you can now bill each **project** to the
subscription that should pay for it — regardless of which account actually ran a
given session. Use two accounts in one repo, or run a session an IDE couldn't
attribute automatically, and the cost still lands on the right subscription.

- New **Classify** tab in the dashboard: your projects, grouped and **ranked by
  cost**, each with a picker to assign it to a subscription — or **Split across
  usage** for a project shared between subscriptions (e.g. when one plan's limit
  isn't enough). Classifying the few highest-cost projects covers most of your
  spend; one **Apply** re-bills everything and refreshes the dashboard.
- New CLI: `claude-stats account classify` lists your projects ranked by cost
  with the total still unassigned; `claude-stats account own` sets a rule by
  project path or git remote (`--path`, `--remote`, `--account <uuid|split>`,
  plus `--list`, `--clear <id>`, `--dry-run`).
- Ownership rules take precedence over automatic attribution. A **split** project
  keeps each session on the account that actually ran it, so its cost divides by
  real usage.

Everything is computed **locally**.

## 0.11.0 — 2026-07-01

### Added — Per-account usage attribution

Claude Stats now works out **which Claude account each session belonged to**, so
your stats split cleanly when you use more than one account (for example a
personal Max plan alongside a work Team plan) on the same machine.

- The dashboard groups usage, cost, and plan value **by account**, with a
  selector to filter to one account at a time.
- Attribution is layered strongest-to-weakest: an OpenTelemetry export (if you
  enable it) → Claude's own telemetry → live-session pins → an observed
  account-switch timeline → a single-account backfill for older history. Each
  session records the source and confidence behind its account.
- New commands: `claude-stats account` shows the current account and the
  accounts known from your history; `account reattribute` recomputes attribution
  across all stored sessions (with `--dry-run`); `account otel ingest` loads an
  OTLP export for exact, no-inference attribution.

Everything is computed **locally**, and email addresses are stored only as a hash.

### Fixed — Overview no longer looks empty at the start of a day or month

In the first hours of a new day or month, the **Day**/**Month** view could show
"0 sessions / 0 tokens" next to a non-zero cost — a session still running across
midnight was counted for cost but not for sessions. Sessions active in the
selected period are now counted consistently, and a genuinely empty period shows
a short hint to switch to **Week** or **All** instead of a wall of zeros.

## 0.10.0 — 2026-06-29

### Fixed — Switching the dashboard to "Month" no longer takes ~a minute

Selecting the **Month** period could hang the dashboard for close to a minute on
a cold cache. The cost-per-task metric was shelling out to `git` and `gh` once
per day per project across the whole window (~30 days), and most of that work —
the author email, the push state, the merged-PR lookup — was identical every
day. It now fetches each project's git/PR data **once over the whole window** and
reuses it per day. Cold "Month" drops from ~57 s to a few seconds; repeated views
stay fast (the digest cache also holds more days now).

### Changed — Per-account subscription *plan type* (different plans per account)

The Settings tab assumed all your subscriptions were the same plan. You can now
set a **plan type per account** — e.g. a personal **Max 20x** alongside a work
**Team Premium** — and selecting a type fills in its standard monthly fee
(still editable).

- Each account row in **Settings → Subscriptions** has its own plan-type picker;
  the single global plan-type/fee fields are gone.
- The Plan tab's headline fee is now the **sum of your accounts' plans**
  (e.g. $200 + $125 = $325), and each account is judged against its own plan
  rather than one shared number.

## 0.9.0 — 2026-06-27

### Added — Subscription fee attribution (per-account fees → per-project shares)

You can now record what each of your Claude subscriptions actually costs and see
that flat monthly fee distributed across the projects it paid for.

- **Settings tab:** set a monthly fee, currency, and label for **each Claude
  account** you use (the accounts are listed automatically from your history).
  This replaces the single global fee for multi-account users while staying
  backward-compatible for single-account ones.
- **Projects tab:** a new **Subscription Fee by Project** card shows each
  account's fee, pro-rated to the selected period, spread across that account's
  projects in proportion to API-equivalent usage. Switch Day/Week/Month/All and
  the attribution recomputes.
- **Per-account pooling, not a global pool:** a work fee only flows to work
  usage and a personal fee only to personal usage — no cross-account leakage.
  Currencies are never mixed; each gets its own subtotal.
- **Honest by design:** a configured account with no usage in the period shows
  as an explicit *idle subscription* line rather than silently inflating active
  projects, and usage that can't be attributed to an account is never invented.
  The configured fees also feed the Plan tab's value verdicts.

## 0.8.0 — 2026-06-27

### Added — Cost-efficiency frontier (value per cost)

A new **Cost-efficiency** panel sits beside the cost-per-successful-task metric
in the dashboard, answering "was AI used as efficiently as possible, and could
the same result have come cheaper?"

- For each kind of work (archetype — mechanical edit, multi-file refactor,
  debugging, research, greenfield), it finds the **frontier model**: the
  cheapest model that has historically cleared the completion proxy on your own
  history at a high success rate, over enough tasks to be meaningful.
- It estimates **recoverable waste** — spend that ran on a pricier model than
  the proven-cheaper alternative — and surfaces concrete **routing levers**.
- **Honest by design:** the estimate is strictly cross-model. On a single-model
  workload (e.g. everything on one model) there is no cheaper alternative to
  route to, so the panel says *"not enough model diversity yet to compute a
  frontier"* rather than inventing a saving. The numbers reconcile
  (`realised − frontier = recoverable`), small samples abstain, and the metric
  rests on the completion proxy, not on survival.
- Fully local and read-only: the panel shows numbers and model names only — no
  prompt text, file paths, or project names leave your machine, and the
  read-only MCP tool carries the same prompt-text-free payload.

## 0.7.1 — 2026-06-26

### Changed — Startup performance

The dashboard now paints fast regardless of how much Claude Code history you
have accumulated. Before, first open re-scanned the entire message history on
every refresh, so load time grew without bound as history piled up ("Crunching
your Claude Code history…" lingering for seconds).

- **Opens on the Day period by default** (was All). `buildDashboard` cost is
  O(messages in the period), so Day keeps first paint sub-300ms no matter the
  total history; widen to Week/Month/All on demand from the period dropdown.
  The CLI `report`/`serve` defaults are unchanged.
- **Faster wide periods too.** Measured on a 214k-message history (warm):
  Day **~3.3s → ~0.14s**, Month **~1.9s → ~0.92s**, All **~3.7s → ~1.3s**.

### Fixed — under the hood (no output change)

Every change below was verified output-preserving against the live database.

- Message-level reads now seek by `timestamp` through a session-membership
  subquery instead of scanning, and adopt message-timestamp period semantics.
- The energy section is aggregated in SQL (`GROUP BY`) rather than looping every
  in-period message in JS.
- A persisted hourly rollup (`message_hourly`, schema V12) serves unbounded
  energy/totals reads — those reads dropped from ~725ms to ~44ms on All — and is
  maintained incrementally by the collector.
- The recap pipeline no longer recomputes its per-day snapshot hash from every
  message before the cache lookup; the warm month floor fell from ~967ms to
  ~242ms.

## 0.7.0 — 2026-06-24

### Added — Outcome accuracy + in-dashboard calibration

Builds on 0.6.0's cost-per-successful-task metric with automatic accuracy
signals and an in-dashboard way to calibrate and turn them on.

- **Calibration view** on the Spending tab, beside the ✓/~/✗ labelling
  controls: how well the proxy and the accuracy signals agree with your labels
  (failed-precision, accuracy, Brier), with a floor verdict that tells you when
  the signals are trustworthy enough to enable.
- **Signal-activation toggle**: turn the experimental accuracy signals on for
  the live rate straight from the dashboard — no config editing.
- **Accuracy signals** (default-off, calibration-gated): conversational
  repair/acceptance, output truncation, rework, failed tool calls (a new
  per-message capture of `is_error` tool results), and revert/fixup commits —
  combined through an evidence scorer with an abstain band so weak or
  contradictory evidence never fabricates a verdict.
- **Opt-in LLM-judge tier** (`cost-per-task --llm-judge`): an independent,
  blinded model rules on ambiguous tasks. Local-first — configure an Ollama (or
  any OpenAI-compatible) endpoint to keep data on the machine.
- **Calibration CLI**: `cost-per-task --calibrate` reports proxy/signal
  agreement against your labels as JSON.

### Fixed

- A committed-but-unpushed task is now classified as success, not in-flight.
- The dashboard shows a loading screen on first open instead of a blank panel
  while it computes.
- The "Cost per Successful Task" detail moved to the Spending tab (the overview
  keeps a compact summary box); the sidebar gained a Spending tab explanation.

## 0.6.0 — 2026-06-23

### Added — Cost per successful task

A new outcome-cost metric: equivalent-API dollars spent per *shipped /
confirmed* task, overall and per model — not per token. It answers "what does
a correct result actually cost?", the question that matters once model
subsidies end.

Outcome is four-state (success / failed / in-flight / unobservable). The
success rate is computed over the *observable* slice (success ∪ failed) only,
never over all tasks, with coverage and the labelled share reported beside it —
so the number never pretends to know more than it does. Below a coverage
floor the dashboard and CLI lead with the exact half (mean cost per attempt)
and warn.

- **Dashboard:** a read-only card on the Overview tab — headline, the
  mean ÷ rate decomposition, coverage/labelled badges, the four-state outcome
  breakdown, and a per-model table.
- **In-dashboard labelling (VS Code only):** per-task success / partial / fail /
  clear controls. Explicit labels override the git/confidence proxy, turning the
  metric from a hypothesis into an eval. This write path is gated to the VS Code
  webview; the read-only `serve` HTTP surface never renders the controls and
  carries no per-task prompt text.
- **CLI:** `claude-stats cost-per-task` (with `--period / --by-model / --json`
  and the usual project/account/repo filters) and `claude-stats task-outcome
  <item> success|partial|fail [--clear]` for labelling.
- **MCP:** a read-only `get_cost_per_task` tool. It reports the metric and how
  much of it is labelled, but cannot set a label — keeping the producer of the
  number separate from the judge of success.

### Changed — Corrected per-task cost attribution

Cost is now summed over each task's own messages (with sub-agent cost folded
into the parent task and counted once), fixing a double-count in the previous
roll-up. **Cost figures for already-recorded days will shift** when the cache
is recomputed — the new numbers are the corrected ones. Per-task cost is also
now broken down by model.

### Fixed — Localized HTML export

`claude-stats report --html` rendered every label as a raw translation key
because it never passed a translator to the dashboard renderer. The exported
HTML is now fully localized.

## 0.5.3 — 2026-05-23

### Fixed — Energy tab now respects the account selector

Selecting an account from the dashboard's account dropdown updated every
panel (Overview, Plan, Spending, byDay, byHour, …) except the Energy
tab, which kept showing aggregate energy/CO₂ across every account in the
store. The dashboard data builder threaded the `accountUuid` filter into
every section's store query — except the energy section, whose
`getMessagesForEnergy` helper did not even accept an account filter.

The energy section now filters by `accountUuid` end-to-end, so totals,
per-day / per-model / per-project breakdowns, cache-impact savings, and
the lifestyle equivalents (natural gas, solar area, wind rotations,
hydro turbine, nuclear waste, transit km, train km) all narrow to the
selected account.

No data-model, locale, or UI-string changes — purely a filtering fix in
the dashboard builder and the message-store query.

## 0.5.2 — 2026-05-23

### Changed — Input-tokens summary card now distinguishes uncached vs. cached

The "Input Tokens" tile on the Overview tab showed only **uncached** input
tokens — the slice of input the model received fresh, billed at the full
input rate. For typical Claude Code sessions cache-read tokens dominate
the actual input volume by 4–5 orders of magnitude (97 %+ cache-hit
rates are normal), so the headline figure could read e.g. 1.6 M while
the model actually consumed 35 B input-side tokens that period. The
label invited a reasonable misread.

The Overview now shows three input tiles instead of one:

- **Total Input** — uncached + cache reads + cache writes. This is the
  number users intuitively expect when they see "input".
- **Input (uncached)** — fresh input tokens billed at the full rate.
  Same number as the old card, just unambiguously labelled now, with
  a hint line ("fresh tokens, billed at full rate").
- **Cache Reads** — separated out so the order-of-magnitude gap is
  visible at a glance.

All three labels translated in the 10 shipped locales (en, de, es, fr,
ja, pl, pt-BR, ru, uk, zh-CN). No change to the underlying data model,
parser, or pricing — only how the existing summary fields are
surfaced.

## 0.5.1 — 2026-05-23

### Added — Per-account / all-accounts toggle in the webview

The dashboard already aggregates sessions across every Claude Code account
whose JSONL has been collected. The CLI `serve` dashboard gained an account
selector in 0.5.0's follow-up commit; this release wires the same selector
through the VS Code extension's webview so users with multiple accounts can
narrow the view to a single one (useful when switching between a personal
account and a team account, or auditing usage on one of them without the
other inflating the totals).

The selector appears next to the Period dropdown and only renders when
**two or more** accounts are present in the local store — single-account
users see the same toolbar they had before. Selecting an account refreshes
the dashboard in place via postMessage; selecting "All accounts combined"
restores the aggregate view.

### Fixed — Dashboard i18n labels in the standalone `serve` HTTP server

The `claude-stats serve` HTTP dashboard was rendering every label as a raw
`dashboard:…` key because the CLI bootstrap only loaded the `cli` i18n
namespace. The VS Code extension was unaffected (it loads `dashboard` via
its own path). `serve` now loads the same locale resources as the
extension, so all 10 shipped languages render translated labels on the
standalone HTTP dashboard as well.

## 0.5.0 — 2026-05-22

### Changed — Energy equivalents: natural gas replaces gasoline

The "liters of gasoline" tile on the Energy tab is gone. It divided period
CO₂ emissions by gasoline's tailpipe emission factor (2.31 kgCO₂/L) — a
confusing framing that mashed together grid emissions and a transport fuel
to produce a number with no clear physical meaning.

Replaced with the volume of natural gas a modern combined-cycle gas
turbine (CCGT, ~55 % electrical efficiency, lower heating value
≈ 9.94 kWh/m³) would burn to deliver the period's electrical energy at
the data-center wall — about 0.183 m³ per kWh of electricity. This is a
direct fuel-input equivalent against a real generation technology, not a
CO₂-equivalence trick.

The new tile auto-formats by magnitude — mL for light users, L for typical
sessions, m³ for heavy use — so the number is always readable. Translated
label, footnote, calculation breakdown, and data-sources entry in all 10
shipped locales (en, de, es, fr, ja, pl, pt-BR, ru, uk, zh-CN). No other
runtime behaviour change.

## 0.4.2 — 2026-04-30

### Added

- **`get_status` MCP tool now reports the running version.** Response gains a
  `version` field (e.g. `"0.4.2"`) so calling agents and the user can verify
  which release of claude-stats is actually serving requests. The MCP server's
  own initialize handshake (`server.serverInfo.version`) also tracks the real
  package version instead of the previously hardcoded `"1.0.0"`. Version is
  resolved at load time from the closest claude-stats `package.json` — works
  for both bundled VSIX and standalone CLI installs.

### Fixed

VSIX size fix. The 0.4.1 `linux-x64` VSIX shipped at 273 MB because
`onnxruntime-node` 1.21 includes a 343 MB CUDA execution provider on
linux-x64 only. transformers.js's Node backend runs CPU-only by default,
so the GPU provider never loaded at runtime — pure dead weight. Same
issue at smaller scale on Windows (DirectML, ~18 MB per `win32-*` leg).

`scripts/prepare-vsix.mjs` now drops known GPU/accelerator providers
after the platform prune:

- `libonnxruntime_providers_cuda.so` (linux-x64, ~343 MB)
- `libonnxruntime_providers_tensorrt.so` (linux-x64, <1 MB)
- `DirectML.dll` (win32-x64 / win32-arm64, ~18 MB each)

`libonnxruntime_providers_shared.so` is kept — it's the shared
infrastructure the CPU provider depends on, not a GPU provider.

Expected per-target VSIX sizes after this release: ~30–55 MB (down from
54 MB on win32, 273 MB on linux-x64). No other runtime behaviour change.

## 0.4.1 — 2026-04-30

CI fixes for the per-target VSIX matrix introduced in 0.4.0 (which never
shipped — the matrix's first run failed on every non-Linux-x64 leg). No
runtime behaviour changes.

- Publish workflow now builds `@claude-stats/core` before each per-target
  package step. Previously this build only ran via the typecheck step,
  which is gated to the `linux-x64` leg, so `darwin-arm64`, Linux ARM64,
  and both Windows legs failed esbuild with `Could not resolve
  @claude-stats/core/...` errors.
- `packages/core` build script no longer uses POSIX `mkdir -p` / `cp -r`
  (those don't exist on Windows runners' default shell). Replaced with
  `node packages/core/scripts/copy-locales.mjs`.

## 0.4.0 — 2026-04-30

### Added — Bundled local embeddings for daily-recap

- **The `Xenova/all-MiniLM-L6-v2` int8 ONNX model now ships inside the extension** (~23 MB, Apache-2.0). The 0.3.0 release ran clustering through Jaccard from the VS Code surface because the `--embeddings=on` flag only worked from the standalone CLI. With the model bundled, `summarize_day` defaults to local semantic clustering — no first-run download, no network access, nothing leaves your machine.
- **Per-target VSIXes** for `darwin-arm64`, `linux-x64`, `linux-arm64`, `win32-x64`, `win32-arm64`. The marketplace serves the right binary to each user. Per-target VSIX size: ~45 MB.
- **`summarize_day` MCP tool** now accepts an `embeddings: 'on'|'off'|'auto'` argument and surfaces a `clusteringMethod: 'embeddings' | 'jaccard'` field on the digest response so the calling agent can verify which path ran.
- **New setting `claude-stats.recap.embeddings`** (`auto` | `off`, default `auto`). Propagates through the env field of the registered MCP entry; restart Claude Code to apply changes.
- **Activation-time SHA-256 integrity check** on the bundled model. A mismatch surfaces a `vscode.window.showWarningMessage` and the recap falls back to lexical clustering — defence in depth on top of the marketplace's own VSIX signature.
- The standalone CLI's `--embeddings` flag continues to work unchanged. CLI users keep their `~/.claude-stats/embed-models/` cache; the extension uses the bundled copy.

### Added — Apple Silicon Mac support note

`onnxruntime-node` 1.21 does not ship Intel-Mac (`darwin-x64`) prebuilts. Intel-Mac users see lexical clustering for now; a WASM-backend variant for Intel-Mac is a future follow-up.

## 0.3.0 — 2026-04-29

### Added — Daily-recap feature

- **`claude-stats recap [--date | --tz | --json | --all]` CLI command** and a **`summarize_day` MCP tool** that return a structured digest of the user's day — clusters of topic segments across sessions joined to author-scoped git activity, ranked by outcome impact, with first prompts quoted verbatim. The pipeline is fully deterministic at the service layer (segment → cluster → git enrichment → cache); LLM synthesis is optional and lives in the calling agent.
- **Confidence scores per item** (`high`/`medium`/`low`) drive default rendering: high+medium shown by default, low items collapsed into "+N brief items (use --all to show)". Computed deterministically — no LLM.
- **Phrase-template bank** at `recap/templates.ts` selects rendering by confidence. Untrusted slots are mandatorily backtick-delimited; backticks in source values are escaped.
- **Self-consistency guard** (`recap/guard.ts`) catches LLM hallucinations against the source digest — flags missing entities, count mismatches, unknown file paths, verb/confidence mismatches.
- **Background pre-computation** via `claude-stats recap precompute --lookback-days N`; `--install-cron` prints a crontab snippet (does NOT modify crontab).
- **User-correctable digests** via `claude-stats recap correct {merge,split,rename,hide,list,remove}`. Persists in `~/.claude-stats/recap-corrections.db` (mode `0o600`) keyed by signature so the same correction applies to recurring tasks across days.
- **Optional local sentence embeddings** for semantic clustering. Pinned `Xenova/all-MiniLM-L6-v2` (int8, 23MB, Apache-2.0); SHA-256 verified before first use; mismatched models deleted, fallback to Jaccard. Opt-in via `--embeddings=on|off|auto`.
- **Incremental digest patcher** (feature flag `--patch-cache`, default off) that splices new messages/commits into the prior digest. Determinism verified — byte-identical to full rebuild.
- **MCP tool description guidance** for calling agents: prompt-caching pattern (`cache_control: ephemeral`), tier-routing (Haiku for classifiers, Sonnet for prose), `max_tokens` caps, and entity-presence post-check.
- **Offline LLM-as-judge tuning script** (`packages/cli/src/recap/tune-segmenter.ts`, maintainer tool). Strict opt-in: `--dry-run` default, sample preview, typed `yes` confirmation, no automatic invocation, redacted auth headers.
- **Parser enrichment** captures `tool_use.input.file_path` (`Edit`/`Write`/`Read`/`MultiEdit`), dirname of `Glob.pattern`, and `Bash.cwd` into the new `messages.file_paths` column. Schema migration v9 → v10, additive and idempotent.

### Security

23+ dedicated negative tests verify every recap-feature gate:

- **Subprocess argument injection (SR-1):** `execFile` with `--` separators and validated email regex; malicious `user.email` (`--output=…`, newlines, leading `-`) cannot inject arguments.
- **Untrusted-slot rendering (SR-2):** every templating path wraps in single backticks and escapes embedded backticks. Markdown injection (`# OWNED`) and envelope-escape attempts blocked.
- **File permissions (SR-3):** all writes under `~/.claude-stats/` go through a shared `fs-secure` helper (`0o700` dirs, `0o600` files, `chmod`-after-write). Pre-existing loose perms tightened.
- **Cache-key correctness (SR-4):** snapshot hash includes sorted project paths and `Intl`-derived TZ. New-project-on-empty-day invalidates correctly.
- **Embedding model integrity (SR-5):** SHA-256 pinned in source; tampered files deleted; no user-supplied model paths.
- **Corrections SQL injection (SR-6):** parameterised queries exclusively; SQL-injection labels stored verbatim, control characters rejected, 200-char cap.
- **LLM-as-judge privacy (SR-7):** tuning script makes 0 API calls without explicit consent; `Authorization` header redacted from error output.
- **Wrap-untrusted preservation (SR-8):** envelope preserved through builder, MCP, JSON CLI, cache, and patcher.

### Internal

- 14 new files under `packages/cli/src/recap/`, 9 new test files. **1,111 project-wide tests passing** (+194 from prior baseline).
- Three-release implementation plan documented under `plans/daily-recap/` (gitignored); full design + security review under `doc/analysis/daily-recap/`.
- New optional dependency: `@huggingface/transformers@^3.0.0` — only loaded when embeddings are enabled and a hash-verified model is on disk.

## 0.2.2 — 2026-04-21

### Security hardening

- **Local dashboard now binds to `127.0.0.1` only** (previously bound to `0.0.0.0`/all interfaces due to a silently-failing double-`listen` call). The dashboard is no longer reachable from the LAN, and a `Host` header allowlist rejects requests that don't claim `localhost` / `127.0.0.1` / `[::1]` — blocking DNS-rebinding attacks from webpages.
- **`POST /api/config` now requires a bearer token.** A fresh token is generated each time the server starts and delivered to the same-origin dashboard SPA via a `SameSite=Strict` cookie. Any webpage attempting to CSRF the local config endpoint is rejected with 401. The token is compared with `crypto.timingSafeEqual`. Read-only `/api/dashboard` / `/api/status` endpoints remain unauthenticated for backward compatibility.
- **MCP tools (`search_history`, `get_session_detail`) now wrap stored prompt text in explicit untrusted-content markers** and updated tool descriptions tell the caller agent to treat the returned text as data, not instructions. Prevents second-order prompt injection where an adversarial string pasted into Claude Code once could later be surfaced to a future agent as a tool result that reinterpreted it as system-level instructions.
- **Prompt sanitization is now escape-based, deny-by-default.** The previous allow-list-based `extractPromptText` has been replaced with a sanitizer that strips known system-injected tag blocks for display cleanliness but then escapes *all* remaining `<` / `>` / `&`. This neutralizes Claude's own function-call vocabulary (`<function_calls>`, `<invoke>`, `<parameter>`), text-completions control tokens (`<|im_start|>`, `[INST]`, etc.), and any invented XML-ish tags — without needing an exhaustive block-list. Sanitization happens BEFORE the 2000-char truncation so a malicious tag cannot survive by splitting its close-tag past the cap.
- **Dashboard HTML template now escapes every user-controlled interpolation** (project paths, prompt previews, model names, MCP server/tool names, account display names, energy regions). A separate fix escapes `<` inside the inline JSON bootstrap block so a value containing literal `</script>` cannot break out of the script tag. This closes an XSS vector that would have fired in both the browser dashboard and the VS Code webview panel.
- **Scanner no longer follows symbolic links** inside `~/.claude/projects/`. Uses `fs.lstatSync` + `isFile()` checks so symlinks and other non-regular entries are skipped.
- Added an invariant comment on the `-e` inline script in `mcp-register.ts` documenting that only `__dirname`-derived paths may be interpolated there — guarding against future code-execution regressions.

### Internal

- New shared sanitizer at `packages/core/src/sanitize.ts`, exported as `@claude-stats/core/sanitize`.
- 44 new security-focused test cases across `parser.test.ts`, `history.test.ts`, `mcp.test.ts`, `template.test.ts`, `scanner.test.ts`, and `server.test.ts`.
- VSIX no longer accidentally bundles `.claude-flow/data/` (added to `.vscodeignore`).

## 0.2.1 — 2026-04-21

- Prompt to reload the window after extension upgrades, so already-open dashboards reconnect to the new extension host. Without reloading, the Refresh button and Period dropdown in an open dashboard silently stop working — VS Code keeps the old extension host attached to existing webviews after an in-place update. The prompt appears once on the activation after any version bump; "Later" dismisses it without reloading.

## 0.2.0 — 2026-04-21

### Added

- **Seven new languages.** Japanese (`ja`), Simplified Chinese (`zh-CN`), French (`fr`), Spanish (`es`), Brazilian Portuguese (`pt-BR`), Polish (`pl`), and Ukrainian (`uk`) — all VS Code surfaces (status bar, welcome state, sidebar help, dashboard, tab descriptions, MCP toasts) follow your VS Code display language. Technical terms (token, cache, MCP, API, Claude Code, Opus/Sonnet/Haiku) are kept in English where native-speaker developers use the English term; UI chrome matches VS Code's own localized terminology per locale.
- **Welcome state** shown when no Claude Code sessions have been collected yet — clear step-by-step instructions instead of an empty dashboard full of zeroed-out charts. Distinguishes the "Claude Code not installed" case from "no sessions recorded yet" and offers different instructions for each.
- **MCP-registration failures are now surfaced as warning toasts** with actionable guidance — no more silent `console.warn` when the extension can't install its MCP server. Distinguishes "no Node.js on PATH" (install Node 22.5+) from write failures (check `~/.claude.json` permissions) from generic errors, so you know what to fix. The dashboard and collector keep working; only the MCP integration is disabled until resolved.
- **Status bar tooltip** is now empty-state-aware, pointing first-time users to setup instructions instead of showing "0 tokens · ~$0.00".

### Internal

- Locale parity CI script (`npm run locales:check`) enforces structural key parity across all locales — missing/extra keys, mismatched `{{placeholders}}`, and mismatched `$(codicons)` all fail the build.
- Opus-driven auto-translation (`npm run locales:fill`) fills missing translation keys in every non-en locale using `claude-opus-4-7`, and a `.github/workflows/locales-fill.yml` workflow runs it automatically on PRs that touch English strings.

## 0.1.4 — 2026-04-20

- Fix stale MCP server path in `~/.claude.json` after extension upgrades (previously caused `MCP error -32000: Connection closed` until the Claude Stats sidebar was manually opened)
- Activate on VS Code startup (`onStartupFinished`) so the MCP registration is refreshed without waiting for the sidebar to be opened
- Notify on every MCP path update — not just first install — so users know to restart Claude Code after upgrading the extension

## 0.1.2 — 2026-04-20

- Fix broken dashboard screenshot on marketplace listing (GitHub org URL was `deotio`, correct is `de-otio`)
- Correct repository, bugs, and homepage URLs in `package.json`

## 0.1.1 — 2026-04-20

- Marketplace metadata: icon, README, CHANGELOG, keywords, bugs URL
- Publisher set to `de-otio`; display name changed to "Claude Stats by de-otio" to resolve marketplace name collision
- No runtime code changes

## 0.1.0 — 2026-04-16

Initial release.

- Dashboard webview with tokens, cost, sessions, cache efficiency, and streaks
- Per-project breakdown and top-conversations chart
- Spending view with model, session, tool, and MCP-server attribution
- Environmental context panel (energy, CO₂, and comparable everyday figures)
- Work profile chart showing the nature of work distribution by project
- Auto-registration of a bundled local MCP server in `~/.claude.json`
- Configurable dashboard auto-refresh interval
