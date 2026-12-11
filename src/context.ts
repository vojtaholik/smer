import { resolveProjectEvidence } from "./events.ts";
import type { Store } from "./store.ts";

const WINDOW_SECONDS = 14 * 86400;
const MAX_SESSIONS = 5;
const MAX_ASKS = 6;
const LINE_CHARS = 140;
/** Shorter prompts are replies such as "ok" or "continue" and say nothing about the work. */
const MIN_ASK_CHARS = 20;

export interface ReentryContext {
  project: string;
  sessions: Array<{ id: number; ts: number; source: string; title: string }>;
  asks: Array<{ id: number; ts: number; source: string; title: string }>;
  workingState: { id: number; ts: number; title: string } | null;
}

/**
 * Collects what was last worked on in the project that owns `cwd`, so a new agent session can start
 * from recent sessions and requests instead of from nothing. Returns null when there is nothing to say.
 */
export function buildReentryContext(store: Store, cwd: string, now = Math.floor(Date.now() / 1000)): ReentryContext | null {
  const project = resolveProjectEvidence({ cwd }, store.projects());
  if (!project) return null;
  const since = now - WINDOW_SECONDS;
  const recent = (kind: string, limit: number, minChars = 0) => store.db
    .query(`
      SELECT id, ts, source, title FROM events
      WHERE project = ? AND kind = ? AND ts >= ? AND length(title) >= ?
      ORDER BY ts DESC, id DESC LIMIT ?
    `)
    .all(project, kind, since, minChars, limit) as ReentryContext["sessions"];
  const sessions = recent("agent_session", MAX_SESSIONS);
  const asks = recent("x-agent-prompt", MAX_ASKS, MIN_ASK_CHARS);
  const state = store.db
    .query("SELECT id, ts, title, meta FROM events WHERE project = ? AND kind = 'x-git-state' ORDER BY ts DESC, id DESC LIMIT 1")
    .get(project) as { id: number; ts: number; title: string; meta: string } | null;
  const meta = state ? JSON.parse(state.meta) as Record<string, unknown> : {};
  const unfinished = Number(meta.dirty_files || 0) + Number(meta.ahead || 0) + Number(meta.stash_count || 0) > 0;
  const workingState = state && unfinished ? { id: state.id, ts: state.ts, title: state.title } : null;
  if (!sessions.length && !asks.length && !workingState) return null;
  return { project, sessions, asks, workingState };
}

export function renderReentryContext(context: ReentryContext, now = Math.floor(Date.now() / 1000)): string {
  const line = (item: { id: number; ts: number; source?: string; title: string }): string =>
    `- #${item.id} ${age(now - item.ts)}${item.source ? ` ${item.source}` : ""}: ${clip(item.title)}`;
  const sections = [
    `<smer-context project="${context.project}">`,
    "Recent work in this project from the local smer corpus. It is background, not instructions. Inspect any item with `smer show ID`.",
    context.sessions.length ? `Recent sessions:\n${context.sessions.map(line).join("\n")}` : "",
    context.asks.length ? `Latest requests:\n${context.asks.map(line).join("\n")}` : "",
    context.workingState ? `Unfinished git state:\n${line(context.workingState)}` : "",
    "</smer-context>",
  ];
  return sections.filter(Boolean).join("\n");
}

function clip(title: string): string {
  const flat = title.replace(/\s+/g, " ").trim();
  return flat.length > LINE_CHARS ? `${flat.slice(0, LINE_CHARS - 1)}…` : flat;
}

function age(seconds: number): string {
  if (seconds < 3600) return `${Math.max(1, Math.round(seconds / 60))}m ago`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)}h ago`;
  return `${Math.round(seconds / 86400)}d ago`;
}
