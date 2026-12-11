import { createHash } from "node:crypto";
import { createReadStream, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { createZstdDecompress } from "node:zlib";
import { truncateUtf8 } from "../bounds.ts";
import { EventValidationError, contentHash, ingestEvent } from "../events.ts";
import type { Store } from "../store.ts";
import type { EventEnvelope, SmerConfig } from "../types.ts";
import { archiveRoot, archiveSources, type ArchiveSource } from "./archive.ts";
import { recursiveFiles, type ProviderRunResult } from "./local.ts";

/** Archived (compressed) bytes one daemon run may read; an explicit backfill has no limit. */
export const PROMPT_RUN_BUDGET_BYTES = 64 * 1024 * 1024;
const MAX_PROMPT_BYTES = 16 * 1024;
/** Changing this invalidates every index signature, so all archived logs are read again. */
const INDEX_VERSION = "v1";

interface Prompt {
  id: string;
  ts: number;
  text: string;
  cwd: string | null;
  sessionId: string;
}

/** Stores one prompt the user wrote as a bounded, redacted `x-agent-prompt` event keyed by session and prompt id. */
export function ingestPrompt(
  store: Store,
  config: SmerConfig,
  prompt: { source: string; sessionId: string; id: string; ts: number; text: string; meta?: Record<string, unknown> },
): "inserted" | "duplicate" {
  const text = truncateUtf8(prompt.text, MAX_PROMPT_BYTES);
  const event: EventEnvelope = {
    ts: prompt.ts,
    source: prompt.source,
    kind: "x-agent-prompt",
    project: null,
    title: prompt.text.replace(/\s+/g, " ").slice(0, 240),
    text,
    meta: { session_id: prompt.sessionId, ...prompt.meta, truncated: text !== prompt.text },
  };
  const ingested = ingestEvent(store, config, event, {
    contentHash: contentHash(prompt.source, `prompt:${prompt.sessionId}:${prompt.id}`),
  });
  return ingested.duplicate ? "duplicate" : "inserted";
}

/** Unclosed or bare markers the harness puts in the user role; none of it is something the person typed. */
const INJECTED = /^(?:<image name=|<\/image>|# AGENTS\.md instructions|Caveat: The messages below|\[Request interrupted|Codex could not read the local image)/;
/** Tags that wrap what the person wrote or pasted. Every other leading `<tag>…</tag>` block is harness or agent traffic. */
const USER_TAGS = new Set(["pasted_content", "user_query"]);

function stripLeadingBlocks(input: string): string {
  let text = input;
  for (;;) {
    const tag = text.match(/^<([A-Za-z][\w-]*)[\s>]/)?.[1];
    if (!tag || USER_TAGS.has(tag)) return text;
    const close = `</${tag}>`;
    const end = text.indexOf(close);
    if (end === -1) return text;
    text = text.slice(end + close.length).replace(/^\s*<user_query>\s*|\s*<\/user_query>\s*$/g, "").trim();
  }
}

function cleanPart(part: string): string {
  const command = part.match(/<command-name>([^<]*)<\/command-name>/);
  if (command) {
    const args = part.match(/<command-args>([\s\S]*?)<\/command-args>/)?.[1]?.trim();
    return args ? `${command[1].trim()} ${args}` : "";
  }
  let text = part
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
    .replace(/^\s*<user_query>\s*|\s*<\/user_query>\s*$/g, "")
    .trim();
  text = stripLeadingBlocks(text);
  // Agent-to-agent relays arrive as terminal pastes; a paste that holds nothing but such blocks is not user input.
  const pasted = text.match(/^<pasted_content[^>]*>([\s\S]*?)<\/pasted_content[^>]*>\s*$/)?.[1];
  if (pasted !== undefined && !stripLeadingBlocks(pasted.trim())) return "";
  const request = text.indexOf(CODEX_REQUEST);
  if (request !== -1) text = text.slice(request + CODEX_REQUEST.length).trim();
  return INJECTED.test(text) ? "" : text;
}

/** Codex prefixes attached files and browser context, then marks where the typed request begins. */
const CODEX_REQUEST = "## My request for Codex:";

function cleanPrompt(parts: string[]): string {
  return parts.map(cleanPart).filter(Boolean).join("\n").trim();
}

function textParts(content: unknown): string[] {
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  return content.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const part = item as Record<string, unknown>;
    return ["text", "input_text"].includes(String(part.type)) && typeof part.text === "string" ? [part.text] : [];
  });
}

function seconds(value: unknown, fallback: number): number {
  const parsed = typeof value === "string" ? Date.parse(value) / 1000 : Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

/** Rows above this size are skipped so one pasted-image or compaction row cannot blow the daemon's memory budget. */
const MAX_ROW_BYTES = 8 * 1024 * 1024;
/** Codex writes `type` and `role` at the start of a row; later matches are nested history, not a new prompt. */
const CODEX_HEAD_BYTES = 512;

const TOOL_RESULT = Buffer.from('"toolUseResult"');

/** Substrings a line must contain before it is worth decoding and parsing; most rows are tool traffic. */
const NEEDLES: Record<string, string[]> = {
  "claude-code": ['"type":"user"', '"queued_command"'],
  codex: ['"role":"user"', '"session_meta"', '"turn_context"'],
  cursor: ['"role":"user"'],
};

async function readPrompts(path: string, provider: string, fallbackSession: string, fallbackTs: number): Promise<Prompt[]> {
  const prompts: Prompt[] = [];
  const needles = NEEDLES[provider].map((needle) => Buffer.from(needle));
  let sessionId = fallbackSession;
  let cwd: string | null = null;

  const consume = (line: Buffer): void => {
    const head = provider === "codex" ? line.subarray(0, CODEX_HEAD_BYTES) : line;
    if (!needles.some((needle) => head.includes(needle))) return;
    // Claude logs every tool result as a user row; skipping them unparsed avoids decoding most of the file.
    if (provider === "claude-code" && line.includes(TOOL_RESULT)) return;
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(line.toString("utf8"));
    } catch {
      return;
    }
    const payload = (row.payload && typeof row.payload === "object" ? row.payload : {}) as Record<string, unknown>;
    const message = (row.message && typeof row.message === "object" ? row.message : {}) as Record<string, unknown>;
    let content: unknown;
    let id: string | null = null;
    if (provider === "claude-code") {
      if (row.isMeta || row.isSidechain || row.isCompactSummary) return;
      // A message typed while the agent is working is logged as a queued attachment, not a user row.
      const queued = (row.attachment && typeof row.attachment === "object" ? row.attachment : {}) as Record<string, unknown>;
      const typedMidTurn = row.type === "attachment" && queued.type === "queued_command"
        && (queued.origin as Record<string, unknown> | undefined)?.kind === "human";
      if (row.type !== "user" && !typedMidTurn) return;
      if (typeof row.sessionId === "string") sessionId = row.sessionId;
      if (typeof row.cwd === "string") cwd = row.cwd;
      content = typedMidTurn ? queued.prompt : message.content;
      id = typeof row.uuid === "string" ? row.uuid : null;
    } else if (provider === "codex") {
      if (typeof payload.cwd === "string") cwd = payload.cwd;
      if (row.type === "session_meta" && typeof payload.id === "string") sessionId = payload.id;
      if (row.type !== "response_item" || payload.type !== "message" || payload.role !== "user") return;
      content = payload.content;
    } else {
      if (row.role !== "user") return;
      content = message.content;
    }
    const text = cleanPrompt(textParts(content));
    if (!text) return;
    const ts = seconds(row.timestamp, fallbackTs);
    const digest = createHash("sha1").update(text).digest("hex").slice(0, 16);
    prompts.push({ id: id ?? `${provider === "cursor" ? prompts.length : ts}:${digest}`, ts, text, cwd, sessionId });
  };

  let carry: Buffer[] = [];
  let carried = 0;
  const flush = (piece: Buffer): void => {
    if (carried + piece.length <= MAX_ROW_BYTES) consume(carry.length ? Buffer.concat([...carry, piece]) : piece);
    carry = [];
    carried = 0;
  };
  for await (const chunk of createReadStream(path).pipe(createZstdDecompress({ chunkSize: 256 * 1024 })) as AsyncIterable<Buffer>) {
    let start = 0;
    for (let end = chunk.indexOf(10, start); end !== -1; end = chunk.indexOf(10, start)) {
      flush(chunk.subarray(start, end));
      start = end + 1;
    }
    if (start < chunk.length) {
      // Keep only the head of an oversized row: enough to stay over the limit without holding the row.
      if (carried <= MAX_ROW_BYTES) carry.push(chunk.subarray(start));
      carried += chunk.length - start;
    }
  }
  flush(Buffer.alloc(0));
  return prompts;
}

/**
 * Reads archived session logs and stores each prompt the user typed as its own `x-agent-prompt` event,
 * so search and timelines see the whole conversation instead of the session's bounded summary.
 */
export async function indexAgentPrompts(
  store: Store,
  config: SmerConfig,
  options: { maxBytes?: number; sources?: ArchiveSource[] } = {},
): Promise<ProviderRunResult> {
  const result: ProviderRunResult = { provider: "prompts", scanned: 0, inserted: 0, duplicates: 0, warnings: [] };
  let budget = options.maxBytes ?? Infinity;
  let deferred = 0;
  for (const source of options.sources ?? archiveSources()) {
    const root = archiveRoot(store.home, source);
    for (const path of recursiveFiles(root, 8)) {
      if (!path.endsWith(".jsonl.zst") || path.includes(`${sep}subagents${sep}`)) continue;
      let stats;
      try {
        stats = statSync(path);
      } catch {
        continue;
      }
      result.scanned += 1;
      const signatureKey = `prompt_index:${createHash("sha1").update(path).digest("hex")}`;
      const signature = `${INDEX_VERSION}:${Math.floor(stats.mtimeMs)}`;
      if (store.setting(signatureKey) === signature) continue;
      if (budget <= 0) {
        deferred += 1;
        continue;
      }
      budget -= stats.size;
      const sourcePath = join(source.root, relative(root, path)).replace(/\.zst$/, "");
      const fallbackSession = sourcePath.split(sep).pop()!.replace(/\.jsonl$/, "").replace(/^rollout-/, "");
      try {
        const prompts = await readPrompts(path, source.provider, fallbackSession, Math.floor(stats.mtimeMs / 1000));
        store.db.transaction(() => {
          for (const prompt of prompts) {
            try {
              const outcome = ingestPrompt(store, config, {
                source: source.provider,
                sessionId: prompt.sessionId,
                id: prompt.id,
                ts: prompt.ts,
                text: prompt.text,
                meta: { cwd: prompt.cwd, jsonl_path: sourcePath },
              });
              if (outcome === "inserted") result.inserted += 1;
              else result.duplicates += 1;
            } catch (error) {
              if (!(error instanceof EventValidationError)) throw error;
              if (result.warnings.length < 20) result.warnings.push(`${path}: ${error.message}`);
            }
          }
        }).immediate();
        store.setSetting(signatureKey, signature);
      } catch (error) {
        if (result.warnings.length < 20) result.warnings.push(`${path}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  if (deferred) result.warnings.push(`${deferred} file(s) deferred to the next run by the ${Math.round((options.maxBytes ?? 0) / 1024 / 1024)} MB budget`);
  return result;
}
