#!/usr/bin/env bun

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

type JsonRecord = Record<string, unknown>;

export interface SlackLinkTarget {
  channel: string;
  targetTs: string;
  threadTs: string;
}

interface SlackContext {
  token: string;
  baseUrl: string;
  teamId: string | null;
}

interface ReadArgs {
  url: string | null;
  channel: string | null;
  since: string;
  limit: number;
  threads: boolean;
  help: boolean;
}

const REQUEST_TIMEOUT_MS = 15_000;
const MAX_PAGES = 20;

export function parseSlackMessageUrl(value: string): SlackLinkTarget {
  const url = new URL(value);
  const match = url.pathname.match(/\/archives\/([^/]+)\/p(\d{11,})/);
  if (!match) throw new Error("Slack URL must contain /archives/CHANNEL/pTIMESTAMP");
  const targetTs = slackTimestamp(match[2]);
  return {
    channel: match[1],
    targetTs,
    threadTs: url.searchParams.get("thread_ts") || targetTs,
  };
}

export function parseSlackSince(value: string, now = Math.floor(Date.now() / 1000)): number {
  const match = value.trim().match(/^(\d+)([mhdw])$/i);
  if (!match) throw new Error("--since must look like 30m, 12h, 7d, or 4w");
  const unit = { m: 60, h: 3600, d: 86400, w: 604800 }[match[2].toLowerCase() as "m" | "h" | "d" | "w"];
  return now - Number(match[1]) * unit;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  if (Boolean(args.url) === Boolean(args.channel)) throw new Error("Provide exactly one of --url or --channel");
  const context = slackContext();
  const users = await slackUsers(context);
  const result = args.url
    ? await readLink(context, users, args.url)
    : await readChannel(context, users, args.channel!, args.since, args.limit, args.threads);
  process.stdout.write(`${JSON.stringify({ ok: true, ...result }, null, 2)}\n`);
}

function parseArgs(argv: string[]): ReadArgs {
  const args: ReadArgs = { url: null, channel: null, since: "7d", limit: 100, threads: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") args.help = true;
    else if (arg === "--threads") args.threads = true;
    else if (arg === "--url") args.url = requiredValue(argv, ++index, arg);
    else if (arg === "--channel") args.channel = requiredValue(argv, ++index, arg);
    else if (arg === "--since") args.since = requiredValue(argv, ++index, arg);
    else if (arg === "--limit") args.limit = Math.max(1, Math.min(200, Number(requiredValue(argv, ++index, arg))));
    else throw new Error(`Unknown option: ${arg}\n${usage()}`);
  }
  if (!Number.isInteger(args.limit)) throw new Error("--limit must be an integer from 1 to 200");
  return args;
}

function requiredValue(argv: string[], index: number, flag: string): string {
  const value = argv[index];
  if (!value || value.startsWith("--")) throw new Error(`${flag} requires a value`);
  return value;
}

function usage(): string {
  return [
    "Read Slack through the existing local read-only credential.",
    "",
    "Usage:",
    "  read-slack.ts --url SLACK_MESSAGE_URL",
    "  read-slack.ts --channel NAME_OR_ID [--since 7d] [--limit 100] [--threads]",
  ].join("\n");
}

function slackContext(): SlackContext {
  const home = smerHome();
  const configPath = join(home, "config.toml");
  let provider: JsonRecord = {};
  if (existsSync(configPath)) {
    const config = Bun.TOML.parse(readFileSync(configPath, "utf8")) as JsonRecord;
    const cloud = config.cloud && typeof config.cloud === "object" ? config.cloud as JsonRecord : {};
    provider = cloud.slack && typeof cloud.slack === "object" ? cloud.slack as JsonRecord : {};
  }
  const configured = typeof provider.keychain === "string" ? provider.keychain : null;
  const services = configured ? [configured] : ["smer-slack", "smem-slack"];
  for (const service of services) {
    const credential = Bun.spawnSync(["security", "find-generic-password", "-s", service, "-w"], {
      stdout: "pipe",
      stderr: "ignore",
    });
    if (credential.exitCode !== 0) continue;
    const token = credential.stdout.toString().trim();
    if (token) {
      return {
        token,
        baseUrl: String(provider.endpoint || "https://slack.com/api").replace(/\/$/, ""),
        teamId: provider.team_id ? String(provider.team_id) : null,
      };
    }
  }
  throw new Error(`Slack credential missing from Keychain (${services.join(" or ")}); run smer doctor --json`);
}

function smerHome(): string {
  const explicit = process.env.SMER_HOME || process.env.SMEM_HOME;
  if (explicit) return resolve(explicit);
  const current = join(homedir(), ".smer");
  const legacy = join(homedir(), ".smem");
  return !existsSync(current) && existsSync(legacy) ? legacy : current;
}

async function readLink(context: SlackContext, users: Map<string, string>, value: string): Promise<JsonRecord> {
  const target = parseSlackMessageUrl(value);
  let rows: JsonRecord[];
  try {
    rows = await pagedMessages(context, "conversations.replies", {
      channel: target.channel,
      ts: target.threadTs,
      limit: "200",
    });
  } catch (error) {
    if (!String(error).includes("thread_not_found")) throw error;
    const body = await slackApi(context, "conversations.history", {
      channel: target.channel,
      oldest: target.targetTs,
      latest: target.targetTs,
      inclusive: "true",
      limit: "1",
    });
    rows = Array.isArray(body.messages) ? body.messages as JsonRecord[] : [];
  }
  const messages = rows.map((row) => normalizeMessage(row, users)).sort((left, right) => Number(left.ts) - Number(right.ts));
  const requested = messages.find((message) => message.ts === target.targetTs) || null;
  return {
    mode: "link",
    sourceUrl: value,
    channel: target.channel,
    requested,
    thread: messages,
  };
}

async function readChannel(
  context: SlackContext,
  users: Map<string, string>,
  selector: string,
  since: string,
  limit: number,
  includeThreads: boolean,
): Promise<JsonRecord> {
  const conversation = await resolveConversation(context, users, selector);
  const channel = String(conversation.id);
  const rows = await pagedMessages(context, "conversations.history", {
    channel,
    oldest: String(parseSlackSince(since)),
    limit: String(Math.min(200, limit)),
  }, limit);
  const collected = [...rows];
  if (includeThreads) {
    const threaded = rows.filter((row) => Number(messageRecord(row).reply_count || 0) > 0).slice(0, 20);
    for (const parent of threaded) {
      const ts = String(messageRecord(parent).ts || "");
      if (ts) collected.push(...await pagedMessages(context, "conversations.replies", { channel, ts, limit: "200" }));
    }
  }
  const unique = new Map<string, JsonRecord>();
  for (const row of collected) {
    const message = normalizeMessage(row, users);
    if (message.ts) unique.set(message.ts, message);
  }
  return {
    mode: "channel",
    channel: {
      id: channel,
      name: conversationName(conversation, users),
      type: conversationType(conversation),
    },
    since,
    messages: [...unique.values()].sort((left, right) => Number(left.ts) - Number(right.ts)).slice(-limit),
  };
}

async function resolveConversation(
  context: SlackContext,
  users: Map<string, string>,
  selector: string,
): Promise<JsonRecord> {
  if (/^[CDG][A-Z0-9]+$/i.test(selector)) return { id: selector.toUpperCase(), name: selector.toUpperCase() };
  const wanted = selector.replace(/^[#@]/, "").toLowerCase();
  let cursor = "";
  do {
    const body = await slackApi(context, "conversations.list", {
      exclude_archived: "true",
      limit: "200",
      types: "public_channel,private_channel,im,mpim",
      ...(context.teamId ? { team_id: context.teamId } : {}),
      ...(cursor ? { cursor } : {}),
    });
    for (const raw of Array.isArray(body.channels) ? body.channels : []) {
      if (!raw || typeof raw !== "object") continue;
      const conversation = raw as JsonRecord;
      if (conversationName(conversation, users).toLowerCase() === wanted) return conversation;
    }
    cursor = nextCursor(body);
  } while (cursor);
  throw new Error(`Slack conversation not found or inaccessible: ${selector}`);
}

async function slackUsers(context: SlackContext): Promise<Map<string, string>> {
  const users = new Map<string, string>();
  let cursor = "";
  do {
    const body = await slackApi(context, "users.list", {
      limit: "200",
      ...(cursor ? { cursor } : {}),
    });
    for (const raw of Array.isArray(body.members) ? body.members : []) {
      if (!raw || typeof raw !== "object") continue;
      const user = raw as JsonRecord;
      const profile = user.profile && typeof user.profile === "object" ? user.profile as JsonRecord : {};
      const id = String(user.id || "");
      const name = String(profile.display_name || profile.real_name || user.real_name || user.name || id);
      if (id) users.set(id, name);
    }
    cursor = nextCursor(body);
  } while (cursor);
  return users;
}

async function pagedMessages(
  context: SlackContext,
  method: string,
  params: Record<string, string>,
  limit = Number.POSITIVE_INFINITY,
): Promise<JsonRecord[]> {
  const rows: JsonRecord[] = [];
  let cursor = "";
  for (let page = 0; page < MAX_PAGES && rows.length < limit; page += 1) {
    const body = await slackApi(context, method, { ...params, ...(cursor ? { cursor } : {}) });
    rows.push(...(Array.isArray(body.messages) ? body.messages as JsonRecord[] : []));
    cursor = nextCursor(body);
    if (!cursor) break;
  }
  return rows.slice(0, limit);
}

async function slackApi(context: SlackContext, method: string, params: Record<string, string>): Promise<JsonRecord> {
  const url = new URL(`${context.baseUrl}/${method}`);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${context.token}` },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (response.status === 429 && attempt === 0) {
      const retryAfter = Number(response.headers.get("retry-after") || 1);
      await Bun.sleep(Math.min(15, Math.max(0, Number.isFinite(retryAfter) ? retryAfter : 1)) * 1000);
      continue;
    }
    if (!response.ok) throw new Error(`Slack HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
    const body = await response.json() as JsonRecord;
    if (body.ok !== true) throw new Error(`Slack API error: ${String(body.error || "unknown_error")}`);
    return body;
  }
  throw new Error("Slack API remained rate limited after one retry");
}

function normalizeMessage(row: JsonRecord, users: Map<string, string>): JsonRecord {
  const message = messageRecord(row);
  const user = String(message.user || message.bot_id || "");
  const bot = message.bot_profile && typeof message.bot_profile === "object" ? message.bot_profile as JsonRecord : {};
  return {
    ts: String(message.ts || row.ts || ""),
    datetime: slackDate(String(message.ts || row.ts || "")),
    author: users.get(user) || String(bot.name || message.username || user || "Unknown"),
    text: messageText(message),
    threadTs: String(message.thread_ts || "") || null,
    replyCount: Number(message.reply_count || 0),
    reactions: Array.isArray(message.reactions) ? message.reactions : [],
  };
}

function messageRecord(row: JsonRecord): JsonRecord {
  return row.message && typeof row.message === "object" ? row.message as JsonRecord : row;
}

function messageText(message: JsonRecord): string {
  const parts = [String(message.text || "")];
  for (const attachment of Array.isArray(message.attachments) ? message.attachments : []) {
    if (!attachment || typeof attachment !== "object") continue;
    const item = attachment as JsonRecord;
    parts.push(String(item.title || ""), String(item.text || ""), String(item.fallback || ""));
  }
  for (const file of Array.isArray(message.files) ? message.files : []) {
    if (!file || typeof file !== "object") continue;
    const item = file as JsonRecord;
    parts.push(`[file: ${String(item.title || item.name || "attachment")}]`);
  }
  return [...new Set(parts.map((part) => part.trim()).filter(Boolean))].join("\n").slice(0, 60_000);
}

function conversationName(conversation: JsonRecord, users: Map<string, string>): string {
  if (conversation.is_im) return users.get(String(conversation.user || "")) || String(conversation.user || conversation.id || "dm");
  return String(conversation.name || conversation.id || "conversation");
}

function conversationType(conversation: JsonRecord): string {
  if (conversation.is_im) return "im";
  if (conversation.is_mpim) return "mpim";
  if (conversation.is_private) return "private_channel";
  return "public_channel";
}

function nextCursor(body: JsonRecord): string {
  const metadata = body.response_metadata;
  return metadata && typeof metadata === "object" ? String((metadata as JsonRecord).next_cursor || "") : "";
}

function slackTimestamp(value: string): string {
  return `${value.slice(0, -6)}.${value.slice(-6)}`;
}

function slackDate(ts: string): string | null {
  const seconds = Number(ts);
  return Number.isFinite(seconds) ? new Date(seconds * 1000).toISOString() : null;
}

if (import.meta.main) {
  main().catch((error) => {
    process.stderr.write(`${JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }, null, 2)}\n`);
    process.exitCode = 1;
  });
}
