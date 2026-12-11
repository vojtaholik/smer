import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, extname, join } from "node:path";
import type { SmerConfig } from "./types.ts";
import type { Store } from "./store.ts";
import { contentHash, ingestEvent } from "./events.ts";
import type { ProviderRunResult } from "./providers/local.ts";
import { ingestPrompt } from "./providers/prompts.ts";

type JsonRecord = Record<string, unknown>;

interface ImportedMessage {
  role: string;
  text: string;
  ts: number;
}

interface ImportedConversation {
  id: string;
  title: string;
  ts: number;
  messages: ImportedMessage[];
}

interface ImportResult {
  conversations: number;
  inserted: number;
  duplicates: number;
  messages: number;
  prompts: number;
}

type ChatSource = "chatgpt" | "claude";

const CHAT_SOURCES: Record<ChatSource, { label: string; parse: (conversation: JsonRecord) => ImportedConversation }> = {
  chatgpt: { label: "ChatGPT", parse: chatGptConversation },
  claude: { label: "Claude", parse: claudeConversation },
};

export function importChatGPT(store: Store, config: SmerConfig, path: string): ImportResult {
  return importChatExport(store, config, "chatgpt", path);
}

export function importClaude(store: Store, config: SmerConfig, path: string): ImportResult {
  return importChatExport(store, config, "claude", path);
}

/**
 * Imports an official chat export (`conversations.json` or the zip that contains it): one bounded
 * `agent_session` event per conversation plus one `x-agent-prompt` event per message the user wrote.
 */
function importChatExport(store: Store, config: SmerConfig, source: ChatSource, path: string): ImportResult {
  if (!existsSync(path)) throw new Error(`Import file not found: ${path}`);
  let raw: string;
  if (extname(path).toLowerCase() === ".zip") {
    const result = Bun.spawnSync(["unzip", "-p", path, "conversations.json"], { stdout: "pipe", stderr: "pipe" });
    if (result.exitCode !== 0) {
      throw new Error(`Could not read conversations.json from export: ${result.stderr.toString().trim()}`);
    }
    raw = result.stdout.toString();
  } else {
    raw = readFileSync(path, "utf8");
  }
  const parsed = JSON.parse(raw);
  const conversations = Array.isArray(parsed) ? parsed as JsonRecord[] : [];
  const { label, parse } = CHAT_SOURCES[source];
  const output: ImportResult = { conversations: conversations.length, inserted: 0, duplicates: 0, messages: 0, prompts: 0 };

  for (const raw of conversations) {
    const conversation = parse(raw);
    const { messages } = conversation;
    if (!messages.length) continue;
    output.messages += messages.length;
    const title = conversation.title || messages.find((message) => message.role === "user")?.text || `${label} conversation`;
    const text = messages
      .map((message) => `${message.role}: ${message.text}`)
      .join("\n\n")
      .slice(0, 64 * 1024);
    const stableId = conversation.id || contentHash(`${source}-anonymous`, title, text);
    const result = ingestEvent(store, config, {
      ts: conversation.ts,
      source,
      kind: "agent_session",
      project: null,
      title: title.replace(/\s+/g, " ").slice(0, 240),
      text,
      meta: {
        conversation_id: conversation.id,
        imported_from: path,
        message_count: messages.length,
        local_import: true,
      },
    }, { contentHash: contentHash(source, stableId), upsert: true });
    if (result.duplicate) output.duplicates += 1;
    else output.inserted += 1;
    for (const message of messages) {
      if (message.role !== "user") continue;
      const prompt = ingestPrompt(store, config, {
        source,
        sessionId: stableId,
        id: `${message.ts}:${contentHash(source, message.text).slice(0, 16)}`,
        ts: message.ts || conversation.ts,
        text: message.text,
        meta: { conversation_id: conversation.id, local_import: true },
      });
      if (prompt === "inserted") output.prompts += 1;
    }
  }
  return output;
}

export function scanChatGPTInbox(store: Store, config: SmerConfig, root = join(store.home, "imports", "chatgpt")): ProviderRunResult {
  return scanImportInbox(store, config, "chatgpt", root);
}

export function scanClaudeInbox(store: Store, config: SmerConfig, root = join(store.home, "imports", "claude")): ProviderRunResult {
  return scanImportInbox(store, config, "claude", root);
}

function scanImportInbox(store: Store, config: SmerConfig, source: ChatSource, root: string): ProviderRunResult {
  const result: ProviderRunResult = { provider: source, scanned: 0, inserted: 0, duplicates: 0, warnings: [], cursor: null };
  if (!existsSync(root)) return result;
  let maxMtime = 0;
  const files = readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isFile() && (entry.name === "conversations.json" || extname(entry.name).toLowerCase() === ".zip"))
    .map((entry) => join(root, entry.name))
    .sort();

  for (const path of files) {
    result.scanned += 1;
    try {
      const stats = statSync(path);
      maxMtime = Math.max(maxMtime, Math.floor(stats.mtimeMs));
      const signature = `${stats.size}:${Math.floor(stats.mtimeMs)}`;
      const signatureKey = `${source}_import:${contentHash(`${source}-inbox`, path)}`;
      if (store.setting(signatureKey) === signature) continue;
      const imported = importChatExport(store, config, source, path);
      result.inserted += imported.inserted;
      result.duplicates += imported.duplicates;
      store.setSetting(signatureKey, signature);
    } catch (error) {
      result.warnings.push(`${basename(path)}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  result.cursor = maxMtime ? String(maxMtime) : null;
  return result;
}

export function importJsonl(
  store: Store,
  config: SmerConfig,
  path: string,
): { lines: number; inserted: number; duplicates: number; rejected: Array<{ line: number; error: string }> } {
  if (!existsSync(path)) throw new Error(`Import file not found: ${path}`);
  const lines = readFileSync(path, "utf8").split(/\r?\n/).filter(Boolean);
  let inserted = 0;
  let duplicates = 0;
  const rejected: Array<{ line: number; error: string }> = [];
  for (let index = 0; index < lines.length; index += 1) {
    try {
      const result = ingestEvent(store, config, JSON.parse(lines[index]));
      if (result.duplicate) duplicates += 1;
      else inserted += 1;
    } catch (error) {
      rejected.push({ line: index + 1, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { lines: lines.length, inserted, duplicates, rejected };
}

function chatGptConversation(conversation: JsonRecord): ImportedConversation {
  return {
    id: String(conversation.id || conversation.conversation_id || ""),
    title: String(conversation.title || ""),
    ts: normalizeTimestamp(conversation.update_time || conversation.create_time || Date.now() / 1000),
    messages: chatGptMessages(conversation),
  };
}

function chatGptMessages(conversation: JsonRecord): ImportedMessage[] {
  const mapping = conversation.mapping;
  if (!mapping || typeof mapping !== "object") return [];
  const output: ImportedMessage[] = [];
  for (const node of Object.values(mapping as JsonRecord)) {
    if (!node || typeof node !== "object") continue;
    const message = (node as JsonRecord).message;
    if (!message || typeof message !== "object") continue;
    const row = message as JsonRecord;
    const author = (row.author || {}) as JsonRecord;
    const content = (row.content || {}) as JsonRecord;
    const parts = Array.isArray(content.parts) ? content.parts : [];
    const text = parts.map((part) => typeof part === "string" ? part : "").filter(Boolean).join("\n").trim();
    if (!text) continue;
    output.push({
      role: String(author.role || "unknown"),
      text,
      ts: normalizeTimestamp(row.create_time || 0),
    });
  }
  return output.sort((a, b) => a.ts - b.ts);
}

/** claude.ai export: `chat_messages` with `sender` of `human` or `assistant` and text in `content` blocks or `text`. */
function claudeConversation(conversation: JsonRecord): ImportedConversation {
  const rows = Array.isArray(conversation.chat_messages) ? conversation.chat_messages as JsonRecord[] : [];
  const messages: ImportedMessage[] = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const blocks = Array.isArray(row.content) ? row.content as JsonRecord[] : [];
    const fromBlocks = blocks
      .map((block) => block && block.type === "text" && typeof block.text === "string" ? block.text : "")
      .filter(Boolean)
      .join("\n")
      .trim();
    const text = fromBlocks || (typeof row.text === "string" ? row.text.trim() : "");
    if (!text) continue;
    messages.push({
      role: row.sender === "human" ? "user" : String(row.sender || "unknown"),
      text,
      ts: normalizeTimestamp(row.created_at || conversation.created_at || 0),
    });
  }
  return {
    id: String(conversation.uuid || ""),
    title: String(conversation.name || ""),
    ts: normalizeTimestamp(conversation.updated_at || conversation.created_at || Date.now() / 1000),
    messages: messages.sort((a, b) => a.ts - b.ts),
  };
}

function normalizeTimestamp(value: unknown): number {
  if (typeof value === "number") return value > 10_000_000_000 ? Math.floor(value / 1000) : Math.floor(value);
  const parsed = Date.parse(String(value));
  return Number.isNaN(parsed) ? Math.floor(Date.now() / 1000) : Math.floor(parsed / 1000);
}
