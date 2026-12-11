# Verification

The test suite proves corpus behavior, provider contracts, setup safety, daemon latency, and the compiled CLI's machine-readable interface.

## Corpus Invariants

Tests cover strict validation, redaction, attribution, dedupe, FTS retrieval, source-scoped search and timelines, per-source stats, and transactional spool recovery.

## Provider Contracts

Provider fixtures cover incremental, bounded, and failure-isolated ingestion across local and cloud sources.

Coverage includes workspace discovery, `.env` key names, shell and git history, bounded agent logs, content-free Cursor save metadata, Figma edit markers, browser and Slack cursors, API pagination, JSONL tails, and executable failure shutdown.

### Bounded Agent Artifacts

Multibyte agent output is truncated by UTF-8 bytes rather than JavaScript character count, keeping every stored title, summary, and metadata object within the event envelope.

### Agent Artifact Failure Isolation

One unreadable or invalid agent artifact yields a bounded warning while other eligible artifacts complete ingestion and the provider remains available.

### Session Archive

Quiet agent logs become private zstd copies that decompress to the exact source bytes, compressed logs are copied unchanged, active logs wait, unchanged logs are skipped, changed logs are replaced, and copies survive source deletion.

### Bounded Archive Sweep

An archive run stops once its source-byte budget is spent yet always completes at least one file, reports the deferred count, and finishes the backlog on later runs.

### Prompt Index

Archived Claude Code, Codex, and Cursor logs yield one event per typed prompt, including mid-turn messages and slash-command arguments, while tool results, injected blocks, relayed agent pastes, and subagent briefs are skipped.

The fixture also proves cwd attribution, prompt-only search, a byte budget that defers files to the next run, and that re-reading a grown log inserts only the new prompt.

### Subagent Log Isolation

A Claude Code subagent log that shares its parent's session id is not summarized, so the parent session event keeps its own content.

### Unreadable Browser History

When every existing browser history file fails to open, the scan throws with the access remedy so the provider becomes unhealthy; a missing history file stays a quiet no-op.

### Slack User Context

A read-only Slack user token captures non-member public channels, private conversations, DMs, human-readable authors, rich message metadata, and encountered thread replies while preserving pagination and per-conversation cursors.

The fixture also verifies bounded `Retry-After` handling, that a second poll updates no duplicate events, and that all four conversation types are requested by default for user tokens.

### Bounded Slack Sweep

Workspace-wide Slack capture processes at most 50 conversations per run, persists completed conversation cursors, and prioritizes the remaining unseen conversations on the next run.

### Canonical Project Attribution

Repository-backed monorepo packages resolve to one canonical repository project, initial discovery repairs unattributed cwd evidence, rescans disambiguate historical aliases, and obsolete aliases without decisive evidence become unattributed.

The fixture uses two repositories with the same package leaf name to verify that historical cwd evidence repairs each event independently, while null or ambiguous labels without evidence remain unattributed without stopping reconciliation.

It also verifies longest-keyword precedence, equal-strength keyword ambiguity, exact canonical-name precedence, package aliases, longest cwd matching, and persistence of an explicit canonical mapping for a repo-less workspace.

### Git Working State

Git state capture emits branch and aggregate working-tree metadata on change while omitting filenames and content, and an unchanged scan produces no new corpus event.

### Bounded Git Sweep

Daemon git capture scans two repositories per two-minute tick in a durable round-robin sweep, while explicit backfills scan every repository and per-project cursors preserve reflog coverage.

### Scan Interval Migration

Legacy generated 60-second intervals migrate to the two-minute scan-heavy defaults, while slower explicit intervals and custom-provider cadence remain unchanged.

### Local Asset Saves

Image save events retain filesystem metadata and project attribution while excluding image bytes from the event corpus, and repeated scans deduplicate an unchanged file version.

### Asset Burst Collapse

Saves across several directories of one project within a clock hour become a single event with exact counts and a bounded file list; another hour or an unattributed directory gets its own event.

A later save updates the burst in place, and a recount that finds fewer files never shrinks a recorded burst.

## Import And Setup

ChatGPT conversation ids upsert across manual and inbox imports, and unchanged inbox files are skipped. Setup installs agent prompts and project metadata without touching launchd or zsh when explicitly opted out.

Legacy database fixtures verify that a renamed binary opens `smem.db` rather than silently creating an empty `smer.db`. LaunchAgent and shell compatibility remain bounded migration behavior.

### Claude Export Import

A claude.ai export becomes one upserted session per conversation with text from content blocks or the legacy text field, plus one prompt event per human message; re-imports and the inbox scan add nothing new.

### Context Hook Install

Installing the SessionStart context hook twice leaves one entry, keeps existing hooks and unrelated settings, skips agents that are not installed, and removal restores the original hooks.

### Agent Command Links

Source installs link every maintained command prompt to the checkout, preserve valid links during fallback runs, and keep embedded copies synchronized for standalone binaries.

### Shared Slack Retrieval Skill

The repository-backed skill explicitly triggers for Slack-reading requests, stays read-only, parses exact message and thread links deterministically, and exposes one helper usable by Codex/ChatGPT agent surfaces and Claude Code.

### Global Agent Guidance

Setup preserves existing Codex and Claude Code instructions while installing a scoped, marker-managed smer context block. Repeated installation is idempotent, and maintained guidance replaces only its own block.

## Runtime Contract

A sibling-process test starts the daemon, emits through the spool, retrieves through FTS, and requires completion within the five-second latency budget.

### Daemon Resource Reclamation

Each provider cycle releases transient scan allocations before sampling RSS. Spool capture stays within five seconds and the daemon remains below 100 MB.

A restart resets stale CPU and error state before its initial scan.

Workspace history reconciliation is catalog-change-driven, reads events in bounded pages, and releases each page so a growing corpus does not become permanent daemon heap.

### Bounded Daemon Generations

Post-GC RSS below 100 MB continues the current process, while reaching the ceiling requests a clean launchd-backed daemon restart.

### Source Log Retention

Diagnostics measure external agent-log count, total bytes, and the largest artifact without reading content or mutating source history.

### Capture Staleness

Diagnostics warn about an enabled provider with a real event history and nothing in 14 days, and stay quiet for active, sparse, or disabled providers.

### Re-entry Context

The re-entry packet contains only the cwd project's recent sessions, substantive requests, and unfinished git state, cites event ids, stays small, and is empty for unknown directories or quiet projects.

### Brief Contract

The versioned brief compares exact current and prior windows, excludes derived observations, bounds detailed output, and attaches corpus event ids to deterministic deltas, failures, outcomes, and open-loop candidates.

### Conditional Pulse

The pulse ignores ambient browser and successful shell activity, summarizes notable work, and advances its durable window so subsequent runs do not repeat events.

### Conditional Pulse Health

The pulse reports stale daemon heartbeats and unhealthy enabled providers even when no notable events occurred during its current window.

### Health Notification State

The pulse notifies once when a health incident begins, suppresses duplicate five-minute alerts even when displayed heartbeat age changes, permits a six-hour reminder, and emits one recovery notification when health returns.

## Performance Gate

The benchmark loads 100,000 events and measures repeated ranked FTS queries against the 100 ms p95 budget.

## Release Gate

The final gate runs in macOS CI and covers tests, the bundle check, the 100k-event benchmark, a standalone build, and `lat check`. Release preparation also verifies the archive checksum, formula syntax, and disposable-home smoke flow.

After the relevant local gate passes, completed task changes are committed and pushed directly to `origin/main`; unrelated or partially verified work remains local.
