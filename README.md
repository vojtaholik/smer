# smer

```text
   _____ __  ____________
  / ___//  |/  / ____/ __ \
  \__ \/ /|_/ / __/ / /_/ /
 ___/ / /  / / /___/ _, _/
/____/_/  /_/_____/_/ |_|
```

[![CI](https://github.com/vojtaholik/smer/actions/workflows/ci.yml/badge.svg)](https://github.com/vojtaholik/smer/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-2f7d32.svg)](LICENSE)
[![macOS](https://img.shields.io/badge/platform-macOS-black.svg)](https://www.apple.com/macos/)

**Local, event-driven work memory. A CLI, not an app.**

smer turns logs your tools already produce into one private, structured timeline at `~/.smer/smer.db`. The corpus is designed for two consumers: you can search it directly, and your own coding agent can mine it for content or evidence-backed workflow improvements. smer never calls an LLM and never sends data anywhere.

> [!NOTE]
> smer is early-stage software and currently targets macOS.

[Install](#install-from-source) | [First minute](#first-minute) | [Providers](#cloud-providers) | [Agent layer](#agent-layer) | [Contributing](CONTRIBUTING.md)

## What works

- SQLite WAL store with synchronized FTS5, BM25 ranking, and recency boost.
- Strict event validation, pre-insert secret redaction, project resolution, and source-aware dedupe.
- Shell capture with exit code and duration; zsh history and git reflog backfill.
- Bounded Claude Code, Codex, and Cursor transcript harvesters, plus content-free Cursor save metadata from local history.
- Every prompt you typed to Claude Code, Codex, or Cursor is its own searchable `x-agent-prompt` event, indexed from the archive.
- `smer context` and an opt-in SessionStart hook open each new agent session with the project's recent sessions, requests, and unfinished git state.
- Idempotent claude.ai export import with the same private inbox flow as ChatGPT.
- Full-transcript archive: every Claude Code, Codex, and Cursor session log is copied into `~/.smer/archive` as zstd, so history survives each tool's own retention.
- Figma desktop activity capture from recent document edit markers, with clean file/node deep links and no document contents.
- Local image-save bursts from development roots: one event per project and hour with counts, sizes, and file names, without image contents.
- Copy-then-read Arc, Chrome, and Chromium history harvesting with domain denylists.
- Workspace discovery from git, package manifests, Vercel, and Wrangler metadata. `.env` bytes after `=` are discarded; only key names are retained for redaction and provider suggestions.
- Vercel, GitHub, Inngest, fal.ai, and Slack polling with credentials held in macOS Keychain.
- Idempotent ChatGPT export import from `conversations.json` or the official export zip, with an optional daemon-polled private inbox.
- Declarative custom API and JSONL providers, plus a supervised executable escape hatch.
- Full-screen terminal search, timeline, stats, an ambient prompt segment, and ADR-001 JSON output.
- Pause/resume gap markers, launchd daemon setup, diagnostics, and agent commands for digest, mining, retro, and provider creation.

No screenshots, OCR, Accessibility API, telemetry, accounts, embeddings, or cloud sync. Browser capture is the only feature that can need Full Disk Access, on macOS versions that protect the browser's data; everything else runs without it.

## Install from source

Build the single binary with Bun 1.2 or newer:

```sh
bun run build
install -m 755 dist/smer ~/.local/bin/smer
smer setup --dev-root ~/Developer
```

On macOS, sign the build before installing it when you use browser capture. A privacy grant such as Full Disk Access is tied to the binary's signature, and an unsigned build gets a new one on every rebuild, which drops the grant. Create a local signing identity once, then sign each build:

```sh
sh scripts/create-signing-identity.sh
bun run build && bun run sign
install -m 755 dist/smer ~/.local/bin/smer
```

The identity is a self-signed certificate named `smer local signing` in your login keychain. It is valid only on your machine.

The included Homebrew formula installs the signed-off release artifact once `v0.1.0` is published:

```sh
brew install --formula https://raw.githubusercontent.com/vojtaholik/smer/main/Formula/smer.rb
```

Until then, use the source build above. A future tap will reduce the Homebrew flow to `brew install smer`.

`smer setup` creates the private store, installs the LaunchAgent, discovers projects, and backfills the last 30 days. It also adds a marker-managed smer context block to `~/.codex/AGENTS.md` and `~/.claude/CLAUDE.md` without replacing other instructions. It prints the optional shell-hook line; pass `--install-shell` to let setup add it to `.zshrc`. Use `--no-launchd` or `--no-backfill` for a narrower setup.

For development, run `bun src/cli.ts ...` or `bun link` from this directory.

## First minute

```sh
smer setup --dev-root ~/Developer --install-shell
smer doctor
smer timeline
smer search 'deploy AND failed' --since 7d
smer
```

Running `smer` with no arguments opens the TUI. In the TUI, type an FTS5 query and press Enter, use arrow keys to navigate, and press Ctrl-O to open a URL or source file.

Run `smer watch` for a live five-minute event feed with daemon and provider health. Use `--since`, `--project`, `--source`, or `--kind` to narrow the view; press `q` or Ctrl-C to exit.

## Commands

```text
smer search "query" [--project P] [--source S] [--kind K] [--since 7d] [--limit 25]
smer timeline [--day YYYY-MM-DD] [--project P] [--source S] [--kind K] [--since 7d]
smer stats [--source S] [--since 30d]
smer brief [--since 7d] [--json]
smer show EVENT_ID
smer watch [--since 5m] [--interval 1s] [--project P] [--source S] [--kind K]
smer emit --source ID --kind KIND --title TEXT [--text TEXT] [--spool]
smer pause 1h | smer resume
smer providers [list|run ID|enable ID|disable ID|add ID|credential ID]
smer workspace scan [ROOT]
smer projects map NAME --path PATH [--domain DOMAIN] [--keyword WORD]
smer backfill [all|shell|git|claude-code|codex|cursor|figma|assets|browser|archive|prompts]
smer import chatgpt EXPORT.zip
smer import claude EXPORT.zip
smer import jsonl EVENTS.jsonl
smer status --segment
smer doctor
smer daemon
smer automation digest enable --at 18:00
smer automation pulse enable --every 5m
smer automation context enable
smer context
```

Every command accepts `--home PATH` and `--json`. JSON responses use:

```json
{
  "ok": true,
  "command": "search",
  "result": [],
  "next_actions": []
}
```

`smer brief` is a deterministic pre-distillation packet. It compares the requested window with the prior equal window, reports bounded deltas, bursts, failure signals, outcomes, project/source counts, open-loop candidates, and capture gaps, and includes evidence event ids for drill-down.

## ChatGPT and Codex

Codex capture is automatic from bounded reads of local `~/.codex` session logs. ChatGPT does not expose a supported local conversation log or read-only API; its desktop cache is encrypted, so smer only consumes official data exports.

Enable the private import inbox once, then place an official export zip or extracted `conversations.json` at its top level:

```sh
smer providers enable chatgpt
cp ~/Downloads/chatgpt-export.zip ~/.smer/imports/chatgpt/
smer providers run chatgpt
smer stats --source chatgpt --since 90d
smer stats --source codex --since 90d
```

The daemon checks the inbox every ten minutes and only reprocesses a file when its size or modification time changes. Conversation ids are upserted, so a newer export updates existing ChatGPT sessions instead of multiplying snapshots. No ChatGPT or Codex token is required.

claude.ai works the same way with its own export (Settings → Privacy → Export data):

```sh
smer providers enable claude
cp ~/Downloads/claude-export.zip ~/.smer/imports/claude/
smer providers run claude
```

Both importers also store each message you wrote as an `x-agent-prompt` event with its original timestamp.

## Event contract

All providers map into one strict envelope:

```json
{
  "ts": 1784140800,
  "source": "claude-code",
  "kind": "agent_session",
  "project": "roomka",
  "title": "Fix Inngest sync on apex domain",
  "text": "Dense searchable text",
  "meta": { "session_id": "abc", "cwd": "/Users/me/Developer/roomka" }
}
```

Built-in kinds are `shell_cmd`, `git_commit`, `agent_session`, `browser_visit`, `deploy`, `api_job`, and `note`. Custom kinds must begin with `x-`. Text is capped at 64KB and timestamps more than 24 hours in the future are rejected.

External emitters should call `smer emit --spool`; this validates and redacts before the spool write. The daemon ingests each spool file in one transaction. Hand-written spool files are accepted for interoperability, but their contents necessarily exist on disk before smer can redact them.

## Project attribution

Workspace discovery seeds path, repo, domain, and keyword signals. Repo-backed packages share one canonical repository project; rescans safely repair historical package labels using exact cwd or repo evidence. The resolver otherwise checks an explicit provider project, longest cwd prefix, repo remote, domain, then the strongest unambiguous title/text keyword. Add an explicit mapping only after reviewing it:

```sh
smer projects map roomka \
  --path ~/Developer/roomka \
  --domain roomka.com \
  --keyword roomka
```

Explicit mappings for repo-less paths persist across later workspace scans.

## Cloud providers

Tokens are prompted without echo and stored in Keychain. Request read-only tokens; smer never copies credentials from project `.env` files.

```sh
smer providers add vercel
smer providers add github --username YOUR_LOGIN
smer providers add inngest --endpoint https://YOUR_READ_API/runs
smer providers add fal --endpoint https://YOUR_READ_API/usage
smer providers add slack --user-token
smer providers run vercel
```

Provider-specific endpoints can also be set in `~/.smer/config.toml`. Scan-heavy local providers default to two-minute intervals; poll intervals are never shorter than 60 seconds.

Cursor is enabled by default and reads completed `.jsonl` or `.txt` transcripts under `~/.cursor/projects/*/agent-transcripts/` with the same 16 MB cap used by other agents. Each session event includes user requests, the final outcome, changed and consulted file paths, shell commands, tool counts, and failures. File contents and diff bodies are excluded. Recent sessions are left alone until they have been idle for ten minutes.

The `prompts` provider is enabled by default and builds on the archive. It reads each archived session log once per change and stores every prompt you typed as an `x-agent-prompt` event with its own timestamp, session id, and project. Tool results, harness reminders, slash-command output, subagent briefs, and relayed agent messages are skipped; prompts are bounded to 16 KB and redacted like any other event. Find them with `smer search "QUERY" --kind x-agent-prompt`; `smer backfill prompts` indexes the whole archive at once.

Browser capture needs read access to the browser's own profile directory. When macOS denies it, the provider turns unhealthy with the remedy in its error: grant the smer binary Full Disk Access, or run `smer providers disable browser`.

The `archive` provider is enabled by default. Every ten minutes it copies agent logs that have been idle for ten minutes into `~/.smer/archive/<provider>/…`, compressed with zstd and mirroring the source layout. That covers Claude Code sessions, subagents, and spilled tool results, Codex rollouts (including Codex's own `.jsonl.zst` files, cloned as-is), and Cursor agent transcripts. Copies are never deleted, so a session stays readable after its tool prunes the original. Daemon runs archive at most 256 MB of source per run; `smer backfill archive` copies everything at once. `smer show EVENT_ID` adds `meta.archive_path` for sessions with a copy; read one with `zstd -dc PATH`. The archive is raw and unredacted, has no size cap, and is turned off with `smer providers disable archive`.

Figma is enabled by default on macOS and polls `~/Library/Application Support/Figma/settings.json` every two minutes. It emits an `x-figma-file` event when a recent document's desktop `editedAt` marker advances. Events include the title, editor type, clean file/node link, and activity timestamps; transient viewport/session parameters, signed thumbnail URLs, and design contents are never stored. Because this is a private desktop schema rather than a supported Figma API, schema changes produce a provider warning instead of stopping the daemon. The marker can reflect document activity rather than a confirmed autosave by the current user.

Assets are enabled by default and poll configured development roots every two minutes. New or modified PNG, JPEG, WebP, GIF, AVIF, HEIC, and SVG files are recorded as one `x-asset-save` event per project and clock hour, with the file count, total size, extension breakdown, and up to 50 file names. A single export stays one named event; an unpacked icon set or a render run is also one event instead of thousands. Image bytes, dimensions, OCR, thumbnails, and visual embeddings are never stored. On macOS the collector uses Spotlight metadata search to avoid recursively walking every project each cycle.

Slack is opt-in. The recommended setup is a workspace-internal app with a user OAuth token and these user scopes: `channels:read`, `channels:history`, `groups:read`, `groups:history`, `im:read`, `im:history`, `mpim:read`, `mpim:history`, and `users:read`. No bot scopes or channel invitations are required, and smer never requests `chat:write`.

Create the app at Slack's app management page, install it to the workspace, then run `smer providers add slack --user-token` and paste its `xoxp-` User OAuth Token into the hidden prompt. The token is stored in macOS Keychain. User-token capture covers every public channel plus private channels, DMs, and group DMs available to the authorizing user; workspace app policy still applies.

By default, the initial run imports 30 days and later runs keep independent timestamp cursors per conversation. Messages retain readable author and conversation names, thread relationships, reactions, links, and file or attachment metadata. Message and file contents beyond Slack's returned metadata are not fetched. Use `--channels` for an optional comma-separated allowlist, `--history-days N` to change the initial window, or `--team-id ID` for an org-wide installation. Bot tokens remain supported for existing setups but only see conversations the bot has joined.

## Custom providers

Place a config at `~/.smer/providers/<id>/provider.toml`. A JSONL tail looks like this:

```toml
[provider.local-tool]
adapter = "log-tail"
path = "~/Library/Logs/local-tool/events.jsonl"
interval = "1m"

[provider.local-tool.map]
ts = "{timestamp}"
kind = "x-local-tool"
project = "{project}"
title = "{action}"
text = "{action} {status} {detail}"
```

API providers add `endpoint`, an optional `cursor`, and `auth = { keychain = "smer-service" }`. Store their token with `smer providers credential <id> --keychain smer-service`. Executable providers use `adapter = "executable"` and a `command` array; they must emit JSONL envelopes and are disabled after five consecutive failures.

The bundled [`add-smer-provider` skill](skills/add-smer-provider/SKILL.md) gives an agent the complete extension workflow.

## Agent layer

Setup installs `~/.smer/CLAUDE.md` and four command prompts:

- `digest.md`: today's blocks, wins, rough project time, open loops, and an optional cited post draft.
- `mine.md`: at least three ranked, evidence-backed content candidates.
- `retro.md`: no more than three concrete workflow changes backed by event ids.
- `new-provider.md`: choose an adapter, write a small provider, validate, run, retrieve, and diagnose.

`smer context` prints a short re-entry packet for the project that owns the current directory: recent agent sessions, the latest substantive requests, and unfinished git state, each with an event id. To have Claude Code and Codex receive it at the start of every session:

```sh
smer automation context enable
```

This adds one SessionStart hook to `~/.claude/settings.json` and `~/.codex/hooks.json`, leaves existing hooks alone, and is undone with `smer automation context disable`. The hook prints nothing for directories that map to no project.

From a stable source checkout, install the command prompts as per-file symlinks so repository updates become active immediately:

```sh
smer commands install --source "$PWD/commands"
```

Setup discovers the checkout automatically when possible and preserves valid existing links. Standalone release binaries fall back to embedded private copies when no source directory is available.

The bundled [`smer` skill](skills/smer/SKILL.md) handles work-memory analysis. [`read-slack`](skills/read-slack/SKILL.md) automatically handles ordinary requests to read Slack messages, threads, channels, and DMs through the existing read-only Keychain credential. Global Codex and Claude Code guidance tells new sessions to consult these skills whenever a request may depend on recent or private work context, while leaving timeless and fully specified questions alone.

Install the same source-backed skills for Codex/ChatGPT agent surfaces and Claude Code:

```sh
mkdir -p ~/.agents/skills ~/.codex/skills ~/.claude/skills
for skill in smer read-slack; do
  ln -s "$PWD/skills/$skill" "$HOME/.agents/skills/$skill"
  ln -s "$PWD/skills/$skill" "$HOME/.codex/skills/$skill"
  ln -s "$PWD/skills/$skill" "$HOME/.claude/skills/$skill"
done
```

Invoke either skill explicitly as `$smer` or `$read-slack`; their descriptions and global guidance also support implicit use. New agent sessions discover newly installed skills and instruction changes.

This local setup does not give ordinary ChatGPT or Claude browser chats access to the private Mac CLI. That requires a separately authenticated MCP or app bridge; adding the instruction without a working retrieval tool would only create a broken promise.

Run a daily digest with your own agent, for example:

```sh
claude -p "$(cat ~/.smer/commands/digest.md)"
```

To schedule that command at 18:00 with a low-priority LaunchAgent, opt in explicitly:

```sh
smer automation digest enable --at 18:00
smer automation digest status
```

Disable it with `smer automation digest disable`. The generated digest stays in `~/.smer/digests/YYYY-MM-DD.md`; the automation shows a local notification but never publishes.

For a quieter near-real-time signal, enable the conditional pulse:

```sh
smer automation pulse enable --every 5m
smer automation pulse status
```

The pulse does not call an AI model. It ignores browser visits and successful shell commands, summarizes notable activity such as commits, agent sessions, edits, Figma updates, and deploys, and always reports stale daemon or unhealthy provider state. Empty healthy windows stay silent. Disable it with `smer automation pulse disable`.

This boundary is deliberate: smer captures and structures; the user's agent does the thinking. Publishing remains human-approved.

## Privacy and budgets

The home directory is forced to mode `700`; config, prompts, and spool files use `600`. Redaction covers common API tokens, GitHub and AWS credentials, JWTs, valid card shapes, non-allowlisted emails, high-entropy tokens, and values adjacent to discovered env key names. `smer doctor` checks database integrity, FTS parity, WAL, provider health, capture staleness, archive coverage, daemon heartbeat, Codex log permissions, likely config secrets, daemon RSS, and estimated 24-hour writes.

The session archive is the one place raw, unredacted content is stored: it mirrors agent logs already on disk, in `600` files, and sits outside the event write budget.

Constitutional budgets are <100MB daemon RSS, <20MB event writes/day, no timer below 60 seconds, <5 seconds from spool to search, and <100ms search at 100k events. The included benchmark currently exercises the last target.

## Development

```sh
bun test
bun run check
bun run benchmark
bun run build
lat check
```

The project has no runtime dependencies beyond Bun and macOS system tools (`git`, `security`, `launchctl`, and `unzip`).

See [CONTRIBUTING.md](CONTRIBUTING.md) for the development workflow and [SECURITY.md](SECURITY.md) for private vulnerability reporting.
