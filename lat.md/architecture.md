# System Architecture

smer is a local Bun CLI and headless daemon that turns existing work logs into a private, structured SQLite event corpus.

## Event Corpus

SQLite WAL is the durable source of truth, with synchronized FTS5 indexes for concurrent lexical retrieval through [[src/store.ts#Store]].

Events share a strict envelope of timestamp, source, kind, project, title, text, and metadata. Built-in kinds remain stable while custom kinds use the `x-` prefix.

## Ingest Pipeline

Every event follows validation, redaction, project resolution, narrow source-aware dedupe, and insertion in [[src/events.ts#ingestEvent]].

Redaction runs before database insertion. Workspace discovery retains `.env` key names while discarding bytes after `=`, allowing adjacent values to be redacted without retaining credentials.

Retry and failure events survive dedupe outside deliberately tiny windows.

### Canonical Project Attribution

Project identity favors deterministic workspace evidence and leaves equally plausible matches unattributed rather than assigning an arbitrary package label.

[[src/events.ts#resolveProject]] gives exact configured names precedence over aliases, then checks the longest cwd prefix, normalized repository remote, configured domain, and longest bounded keyword. Alias or keyword matches must agree on one canonical name.

[[src/providers/workspace.ts#scanWorkspaces]] names every repo-backed package after the repository slug. A rescan first applies collision-safe label aliases, then repairs individual events from cwd, repo, or domain evidence. Obsolete configured aliases with no decisive evidence become unattributed, while unknown external labels remain intact.

Explicit `projects map` updates target the requested path instead of borrowing another same-named project's metadata. Repo-less path mappings persist across discovery, while null projects without cwd, repo, or domain evidence remain safely unattributed.

Workspace scan results report the number of changed historical events so a migration is observable and a subsequent zero-change scan can prove idempotence. A stable project-catalog signature gates that pass; first discovery repairs unattributed evidence, while unchanged scans never reread the corpus.

## Capture Runtime

The daemon in [[src/daemon.ts#runDaemon]] watches the spool, runs providers on bounded schedules, and records resource samples. Explicit pause windows still stop capture.

Startup resets prior-process CPU and error state and publishes a fresh heartbeat before the initial provider scan.

After provider work and strong GC, a process at the 100 MB RSS ceiling records its reason and exits cleanly. launchd immediately starts a fresh generation, bounding allocator and framework page-in growth without dropping durable state.

Historical project repairs stream event metadata in bounded pages, apply updates in small transactions, and release each page before continuing. Routine workspace scans skip this work until the project catalog changes.

External emitters use [[src/spool.ts#spoolEvent]] so validated events reach disk safely. [[src/spool.ts#drainSpool]] recovers interrupted files, batches inserts, and quarantines rejected lines for review.

### Stable Binary Identity

Source builds on macOS are signed with a self-signed identity so a privacy grant survives a rebuild.

macOS ties grants such as Full Disk Access to a binary's code signature. A compiled Bun binary carries an ad-hoc signature that changes with every build, so each reinstall silently drops the grant and browser capture fails. `scripts/create-signing-identity.sh` creates the `smer local signing` certificate in the login keychain once, and `bun run sign` signs `dist/smer` with it under the identifier `dev.smer.cli`. The signature's designated requirement is then the identifier plus that certificate, which is the same for every build.

## Provider System

Built-in and custom collectors share health and cursor state through [[src/providers/index.ts#runProvider]]. One provider failure never stops unrelated capture.

Local collectors cover shell history, git reflogs and emit-on-change working-state metadata, bounded agent transcripts, Figma edit markers, saved asset metadata, and copy-then-read Chromium history. Cloud collectors use Keychain credentials.

Browser history is the one collector whose total failure is a provider failure: when no history file can be read, [[src/providers/local.ts#scanBrowsers]] throws so the provider turns unhealthy instead of reporting an empty, healthy run. macOS can deny another app's data to an unprivileged binary, and that denial names the Full Disk Access remedy.

Agent transcript capture reads bounded head and tail slices, produces UTF-8 byte-bounded summaries and metadata, and skips unchanged artifacts by signature. Claude Code subagent logs carry their parent's session id, so [[src/providers/local.ts#isClaudeSessionLog]] keeps them out of session summaries; they are archived but never replace the parent's event. One malformed or oversized artifact becomes a bounded warning rather than making its provider unhealthy; systemic store and runtime failures still propagate.

Claude, Codex, and Cursor own their raw source logs, and smer never deletes or rewrites them. Corpus summaries retain source pointers, [[architecture#Provider System#Session Archive]] keeps a full copy, and `smer doctor` reports external log growth and archive coverage.

Git capture uses a durable two-repository-per-two-minutes round-robin sweep with per-project reflog cursors; explicit backfills still visit every repository. Working-state events record only branch, dirty-file count, ahead/behind counts, and stash depth. They never retain filenames, diffs, or file contents, and unchanged state does not emit another event.

ChatGPT and claude.ai use private import inboxes because neither exposes a supported local conversation log and smer does not call private conversation APIs. The daemon polls `~/.smer/imports/chatgpt` and `~/.smer/imports/claude` for changed official export ZIPs or `conversations.json`. Each conversation becomes one upserted `agent_session` event and each message the user wrote becomes an `x-agent-prompt` event; Codex and Claude Code remain local JSONL capture.

Figma polling reads recent-tab metadata from the desktop app's private `settings.json` and advances a per-file `editedAt` cursor. Events retain clean file/node links and timestamp metadata, but omit viewport state, session parameters, signed thumbnail URLs, and document contents. Missing or changed desktop state degrades to a warning because the schema is not a supported Figma API.

Asset polling uses filesystem metadata search under configured development roots and records saves as bursts: [[src/providers/assets.ts#scanAssets]] emits one `x-asset-save` event per project and clock hour, so an unpacked icon set or a render run is one event instead of thousands. Saves outside any project group by directory.

A burst event carries the file count, total bytes, directory count, per-extension counts, first and last save time, and up to 50 file names relative to their common directory. It stores no image bytes, dimensions, OCR, thumbnails, or visual embeddings. Each scan starts at an hour boundary and recomputes every burst it touches from the filesystem, so the event is updated in place without counters or cursors that could drift, and an unchanged burst is not rewritten. A recount that finds fewer files, because some were deleted or saved again later, leaves the recorded burst as it is; [[src/providers/assets.ts#recordAssetBursts]] only ever grows one.

Cursor creates one bounded event per completed Agent session and one lightweight event per saved project file found in its local-history indexes. Save events retain path and timestamp metadata but never read snapshot contents or diff bodies.

Slack capture prefers a read-only user OAuth token, covering all public conversations and the private channels, DMs, and group DMs available to that user without bot invitations. Events retain readable authors, conversation type, threads, reactions, links, and bounded attachment metadata with independent conversation cursors.

Slack sweeps prioritize unseen conversations, then rotate through at most 50 conversations per run with a durable index. Requests have a 15-second deadline and one bounded rate-limit retry, so workspace-wide context converges without wedging the daemon. Optional allowlists narrow capture; bot tokens remain membership-limited.

Custom providers use declarative API polling or JSONL tails where possible. Executables are the escape hatch and disable after five consecutive failures.

### Prompt Index

The `prompts` provider reads archived session logs and stores every prompt the user typed as its own `x-agent-prompt` event, so search and timelines cover whole conversations, not only each session's bounded summary.

[[src/providers/prompts.ts#indexAgentPrompts]] streams each archived `.jsonl.zst` once per change, decodes only rows that can hold a user prompt, and skips rows above 8 MB. A prompt carries its own timestamp, session id, cwd, and source-log path, is bounded to 16 KB, and passes through the same redaction and project attribution as every other event via [[src/providers/prompts.ts#ingestPrompt]].

Only what the person wrote counts. Tool results, harness reminders, skill bodies, slash-command output, subagent briefs, relayed agent-to-agent messages, and any leading `<tag>…</tag>` block are dropped; a slash command keeps its name and arguments, and Codex's attached-file preamble is cut at the typed request. Messages typed while Claude Code was working are read from their queued-attachment rows.

Prompt ids come from the source (Claude Code row uuid) or from timestamp plus text digest, so re-reading a grown log inserts only new prompts. Daemon runs stop after 64 MB of archived bytes and finish at least one file; `smer backfill prompts` reads everything. Prompt events never trigger the pulse.

### Session Archive

The `archive` provider copies every quiet agent log into `~/.smer/archive` as zstd, so complete transcripts outlive the retention windows of the tools that wrote them. Events stay bounded summaries; the archive is the full record.

[[src/providers/archive.ts#archiveAgentLogs]] covers Claude Code session and subagent `.jsonl` files plus spilled `tool-results`, Codex rollouts in both `.jsonl` and Codex's own `.jsonl.zst` form, and Cursor agent transcripts. The layout mirrors the source as `archive/<provider>/<root>/<relative path>.zst`; logs that are already compressed are cloned unchanged under the same name.

The archived copy carries the source mtime and that is the only state: a matching mtime means current, so a deleted archive heals itself and no database rows are involved. A log is archived once it has been idle for ten minutes, and a changed log is recompressed whole into a `.partial` file and renamed, which stays correct even if a tool rewrites its log. Copies are never removed when the source disappears.

Daemon runs stop after 256 MB of source bytes but always finish at least one file, so a backlog converges across ten-minute runs without holding the capture loop. `smer backfill archive` runs without a limit.

`smer show` adds `meta.archive_path` when [[src/providers/archive.ts#archivePathForSource]] resolves the event's source log to an existing copy, giving agents the full transcript after the summary runs out. The pointer is computed at read time, so it never names a missing file.

## Retrieval Surfaces

The CLI command router in [[src/cli.ts#main]] exposes source-aware search, timeline, stats, setup, provider control, imports, diagnostics, and ADR-001 JSON output.

The deterministic brief in [[src/brief.ts#buildBrief]] compares equal half-open windows, proposes bounded anomaly and open-loop candidates, and carries evidence event ids plus capture-health caveats in a versioned schema.

`smer context` prints the re-entry packet from [[src/context.ts#buildReentryContext]] for the project that owns the current directory: up to five agent sessions and six substantive requests from the last 14 days, plus the latest git working state when it is dirty, ahead, or stashed. It is a few hundred bytes, cites event ids, and prints nothing when the directory maps to no project or the project has no recent work.

Running the binary without a command opens [[src/tui.ts#runTui]], a full-screen terminal search interface with event detail and source deep links.

`smer watch` opens a live terminal feed with daemon and provider health. The conditional pulse reports non-ambient events or health failures and persists its last window to avoid duplicate notifications.

Health notifications are incident-aware: the first failure notifies, unchanged failures remain quiet for six hours even as displayed heartbeat age changes, reminders are bounded, and recovery produces one closing notification.

## Agent Layer

Setup installs local digest, content-mining, workflow-retro, and provider-authoring prompts while keeping analysis inside the user's chosen agent subscription.

Analysis prompts begin with the deterministic brief and verify candidates against cited events.

Source-checkout installs link maintained command prompts into `~/.smer/commands` so updates become active immediately. Standalone binaries retain embedded copy fallback, and a valid existing link set is never replaced by fallback copies.

The bundled `smer` skill gives Codex and Claude Code one shared query workflow for evidence-backed synthesis, explicit inference, and event-id citations. A single repository-backed skill can be linked into both agents' global skill directories.

[[src/setup.ts#installGlobalAgentGuidance]] adds one marker-managed context block to the user's global Codex and Claude Code instruction files. It preserves unrelated instructions and tells agents to retrieve smer only when recent or private work context may matter.

`smer automation context enable` adds a SessionStart hook to Claude Code and Codex through [[src/setup.ts#installContextHook]], so every new session opens with `smer context --hook` output as additional context. The hook is opt-in, leaves other hooks and settings untouched, is removed by `disable`, and stays silent on any error so it can never block a session.

Ordinary browser-only ChatGPT and Claude sessions remain outside this local agent layer. They need a separately authenticated remote MCP or app bridge before they can safely receive equivalent guidance.

The bundled `read-slack` skill triggers on ordinary Slack-reading requests across Codex/ChatGPT agent surfaces and Claude Code. It searches smer's corpus across conversations, while [[skills/read-slack/scripts/read-slack.ts#main]] uses the same Keychain credential for exact links and fresh named-channel context.

Project reconstruction follows explicit continuation pointers from captured events into the resolved local workspace. Referenced files, directories, branches, and project-native ledgers are inspected read-only before synthesis, with shorthand paths treated as clues rather than silently ignored.

The bundled `add-smer-provider` skill documents adapter selection, Keychain credential handling, envelope mapping, verification, and health diagnosis.

## Privacy And Budgets

All state lives under `~/.smer` with private permissions, no telemetry, no screen capture, and no macOS TCC permissions.

Constitutional limits are under 100 MB daemon RSS, under 0.3 percent steady CPU, under 20 MB event writes per day, no timer below 60 seconds, under 5 seconds to search, and under 100 ms search at 100k events.

`smer doctor` reports capture staleness: an enabled provider with at least 20 events and none in 14 days is flagged, which catches a collector that keeps running but silently stopped producing.

The session archive sits outside the event write budget and outside redaction: it holds raw, unredacted copies of logs that already exist on the same disk, in `600` files under `700` directories. It grows with agent usage and has no size cap; `smer providers disable archive` opts out.

## Legacy Compatibility

The smer identity migration preserves existing corpora, custom providers, scripts, and credentials without requiring immediate downstream changes.

`SMEM_HOME`, `~/.smem`, `smem.db`, `smem-*` Keychain services, old shell-hook markers, and LaunchAgent labels are recognized as migration inputs. New installations, generated files, and agent skills use the smer identity.
