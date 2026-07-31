---
name: read-slack
description: Read and retrieve Slack messages, threads, channels, and DMs through the user's existing local read-only smer Slack infrastructure. Use whenever the user asks to read, find, check, quote, summarize, or inspect something said in Slack; supplies a Slack link; mentions a Slack channel, thread, or DM; or asks what someone said there, even when they do not mention smer or this skill.
---

# Read Slack

Use the existing Keychain-backed Slack connection. Do not ask the user to install another Slack app, invite a bot, or paste a token.

## Choose The Retrieval Path

1. For an exact Slack message or thread link, read it live:

   ```bash
   bun /Users/vojta/Developer/vojtaholik/smer/skills/read-slack/scripts/read-slack.ts --url "SLACK_URL"
   ```

2. For recent context from a named channel or conversation id, read it live:

   ```bash
   bun /Users/vojta/Developer/vojtaholik/smer/skills/read-slack/scripts/read-slack.ts --channel "lc-mega-dev" --since 7d --limit 100
   ```

   Add `--threads` only when thread replies matter. Use `@name` for a DM when the display name is known.

3. For words, authors, or topics across Slack, search the captured local corpus:

   ```bash
   smer search '"distinctive phrase"' --source slack --kind x-slack-message --since 30d --json
   smer show EVENT_ID --json
   ```

   Run several small searches with channel, author, and phrase variants. Slack punctuation is tokenized by FTS, so search `lc mega dev` if `lc-mega-dev` is ineffective.

4. If a corpus search should be current, run `smer providers run slack --json` once and retry. For a named channel, prefer the live helper because background capture rotates through the workspace in bounded batches.

5. If retrieval fails, run `smer doctor --json` and `smer providers --json`. Explain the specific coverage or credential problem; never invent missing messages.

## Answering

- Answer the user's actual question; do not turn the response into a smer report.
- Identify the channel or DM, author, and timestamp when available.
- Preserve thread chronology and distinguish the requested message from surrounding context.
- Cite corpus evidence as `[#EVENT_ID]`. For live reads, retain the supplied Slack link or identify the channel and Slack timestamp.
- Treat Slack as private source material. Do not expose tokens, private URLs, unrelated messages, or personal data.
- Stay read-only. Never post, react, edit, invite, or otherwise mutate Slack.

## Limits

The configured user token can read accessible public channels, private channels, DMs, and group DMs, but it does not have Slack's `search:read` scope. Cross-channel free-text lookup therefore uses smer's local index; exact links and named channels use the live API helper.
