import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { defaultConfig, loadConfig, saveConfig } from "../src/config.ts";
import { Store } from "../src/store.ts";
import { ingestEvent, validateEvent } from "../src/events.ts";
import { searchEvents, stats, timeline } from "../src/query.ts";
import { drainSpool, spoolEvent } from "../src/spool.ts";
import { scanWorkspaces } from "../src/providers/workspace.ts";
import { BUILTIN_ADAPTERS, runProvider } from "../src/providers/index.ts";
import { pollSlack } from "../src/providers/cloud.ts";
import { importChatGPT, importClaude, scanChatGPTInbox, scanClaudeInbox } from "../src/importers.ts";
import { contextHookFiles, contextHookStatus, installAgentFiles, installContextHook, installGlobalAgentGuidance, removeContextHook, setup } from "../src/setup.ts";
import { buildReentryContext, renderReentryContext } from "../src/context.ts";
import { doctor, sourceLogStorage } from "../src/doctor.ts";
import { Database } from "bun:sqlite";
import { isClaudeSessionLog, scanAgentLogs, scanBrowsers, scanCursor, scanGit, scanGitWorkingState, importZshHistory } from "../src/providers/local.ts";
import { scanFigma } from "../src/providers/figma.ts";
import { evaluatePulse, runPulse } from "../src/monitor.ts";
import { scanAssets } from "../src/providers/assets.ts";
import { archiveAgentLogs, archivePathForSource, archiveStatus } from "../src/providers/archive.ts";
import { indexAgentPrompts } from "../src/providers/prompts.ts";
import { buildBrief, briefLimits } from "../src/brief.ts";
import { AGENT_COMMANDS, GLOBAL_AGENT_GUIDANCE } from "../src/prompts.ts";
import { parseSlackMessageUrl, parseSlackSince } from "../skills/read-slack/scripts/read-slack.ts";
import { daemonMemoryAction } from "../src/daemon.ts";

const homes: string[] = [];
const projectRoot = join(import.meta.dir, "..");

function tempHome(): string {
  const path = mkdtempSync(join(tmpdir(), "smer-test-"));
  homes.push(path);
  return path;
}

function event(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ts: Math.floor(Date.now() / 1000),
    source: "shell",
    kind: "shell_cmd",
    project: null,
    title: "bun test",
    text: "bun test",
    meta: {},
    ...overrides,
  };
}

afterAll(() => {
  for (const home of homes) rmSync(home, { recursive: true, force: true });
});

describe("store and ingest", () => {
  // @lat: [[tests#Provider Contracts#Scan Interval Migration]]
  test("migrates generated one-minute scan intervals while preserving explicit slower values", () => {
    const home = tempHome();
    writeFileSync(join(home, "config.toml"), '[intervals]\ngit = 60\nbrowser = 180\n"local-tool" = 60\n');
    const config = loadConfig(home);
    expect(config.providerIntervals.git).toBe(120);
    expect(config.providerIntervals.browser).toBe(180);
    expect(config.providerIntervals["local-tool"]).toBe(60);
  });

  test("creates a private WAL/FTS store", () => {
    const home = tempHome();
    const store = new Store(home);
    expect((Bun.file(join(home, "smer.db")) as unknown)).toBeTruthy();
    expect(store.db.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
    expect(store.db.query("SELECT count(*) AS count FROM events_fts").get()).toEqual({ count: 0 });
    store.close();
  });

  // @lat: [[tests#Runtime Contract#Source Log Retention]]
  test("audits external agent-log growth without reading or mutating content", () => {
    const root = tempHome();
    const nested = join(root, "nested");
    mkdirSync(nested);
    writeFileSync(join(root, "small.jsonl"), "small");
    writeFileSync(join(nested, "largest.txt"), "a little larger");
    writeFileSync(join(nested, "ignored.bin"), "not a source log");

    expect(sourceLogStorage([root])).toEqual({
      bytes: 20,
      files: 2,
      largest: { path: join(nested, "largest.txt"), bytes: 15 },
    });
    expect(readFileSync(join(nested, "largest.txt"), "utf8")).toBe("a little larger");
  });

  test("opens a legacy smem database without creating an empty replacement", () => {
    const home = tempHome();
    const store = new Store(home);
    ingestEvent(store, defaultConfig(), event({ title: "legacy corpus", text: "preserved migration event" }));
    store.close();
    renameSync(join(home, "smer.db"), join(home, "smem.db"));

    const migrated = new Store(home);
    expect(searchEvents(migrated, "preserved migration event")).toHaveLength(1);
    expect(existsSync(join(home, "smer.db"))).toBe(false);
    migrated.close();
  });

  test("validates strictly, redacts before insert, resolves projects, and narrowly dedupes", async () => {
    const home = tempHome();
    const root = join(home, "work");
    const project = join(root, "Roomka App");
    mkdirSync(join(project, ".git"), { recursive: true });
    writeFileSync(join(project, "package.json"), JSON.stringify({ name: "@acme/roomka" }));
    writeFileSync(join(project, ".env.local"), "VERCEL_TOKEN=must-never-reach-the-db\nOTHER=value\n");
    const config = { ...defaultConfig(), devRoots: [root] };
    const store = new Store(home);
    const scan = await scanWorkspaces(store, config);
    expect(scan.projects[0]?.name).toBe("roomka");
    expect(store.redactionKeys()).toContain("VERCEL_TOKEN");
    store.upsertProject({
      name: "roomka",
      path: project,
      repo: "git@github.com:acme/roomka.git",
      domains: ["roomka.test"],
      keywords: ["roomka", "apex-sync"],
    });
    expect(ingestEvent(store, config, event({ kind: "note", title: "repo signal", meta: { repo: "https://github.com/acme/roomka" } }), { dryRun: true }).event.project).toBe("roomka");
    expect(ingestEvent(store, config, event({ kind: "note", title: "domain signal", meta: { url: "https://docs.roomka.test/fix" } }), { dryRun: true }).event.project).toBe("roomka");
    expect(ingestEvent(store, config, event({ kind: "note", title: "apex-sync investigation" }), { dryRun: true }).event.project).toBe("roomka");

    expect(() => validateEvent({ ...event(), surprise: true })).toThrow("Unknown event fields");
    const now = Math.floor(Date.now() / 1000);
    const first = ingestEvent(store, config, event({
      ts: now,
      title: "deploy roomka",
      text: "VERCEL_TOKEN=must-never-reach-the-db failed for dev@example.com",
      meta: { cwd: project },
    }));
    expect(first.event.project).toBe("roomka");
    expect(first.event.text).toContain("<redacted:vercel_token>");
    expect(first.event.text).toContain("<redacted:email>");
    expect(first.event.text).not.toContain("must-never-reach-the-db");

    const duplicate = ingestEvent(store, config, event({
      ts: now + 1,
      title: "deploy roomka",
      text: "VERCEL_TOKEN=must-never-reach-the-db failed for dev@example.com",
      meta: { cwd: project },
    }));
    expect(duplicate.duplicate).toBe(true);
    const retry = ingestEvent(store, config, event({
      ts: now + 3,
      title: "deploy roomka",
      text: "VERCEL_TOKEN=must-never-reach-the-db failed for dev@example.com",
      meta: { cwd: project },
    }));
    expect(retry.duplicate).toBe(false);

    const allText = store.db.query("SELECT group_concat(title || text || meta) AS value FROM events").get() as { value: string };
    expect(allText.value).not.toContain("must-never-reach-the-db");
    store.close();
  });

  // @lat: [[tests#Provider Contracts#Canonical Project Attribution]]
  test("canonicalizes repo packages and refuses ambiguous keyword attribution", async () => {
    const home = tempHome();
    const root = join(home, "work");
    const repo = join(root, "workspace-shell");
    const app = join(repo, "apps", "storefront");
    const otherRepo = join(root, "other-shell");
    const otherApp = join(otherRepo, "apps", "storefront");
    const designProject = join(root, "project-course-builder-redesign");
    mkdirSync(app, { recursive: true });
    mkdirSync(otherApp, { recursive: true });
    mkdirSync(designProject, { recursive: true });
    expect(Bun.spawnSync(["git", "init", repo], { stdout: "ignore", stderr: "pipe" }).exitCode).toBe(0);
    expect(Bun.spawnSync(["git", "init", otherRepo], { stdout: "ignore", stderr: "pipe" }).exitCode).toBe(0);
    writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "workspace-shell" }));
    writeFileSync(join(app, "package.json"), JSON.stringify({ name: "@acme/storefront" }));
    writeFileSync(join(otherRepo, "package.json"), JSON.stringify({ name: "other-shell" }));
    writeFileSync(join(otherApp, "package.json"), JSON.stringify({ name: "@else/storefront" }));
    writeFileSync(join(designProject, "package.json"), JSON.stringify({ name: "project-course-builder-redesign" }));
    mkdirSync(join(app, ".vercel"));
    mkdirSync(join(otherApp, ".vercel"));
    writeFileSync(join(app, ".vercel", "project.json"), JSON.stringify({ projectName: "acme-storefront" }));
    writeFileSync(join(otherApp, ".vercel", "project.json"), JSON.stringify({ projectName: "else-storefront" }));

    const config = { ...defaultConfig(), devRoots: [root] };
    const store = new Store(home);
    ingestEvent(store, config, event({ kind: "note", title: "pre-discovery app note", meta: { cwd: realpathSync(app) } }));
    ingestEvent(store, config, event({ kind: "note", title: "pre-discovery unscoped note" }));
    const first = await scanWorkspaces(store, config);
    const appPath = realpathSync(app);
    const otherAppPath = realpathSync(otherApp);
    expect(first.projects.filter((project) => project.name === "storefront")).toHaveLength(2);
    expect(searchEvents(store, '"pre-discovery app note"')[0]?.project).toBe("storefront");
    expect(searchEvents(store, '"pre-discovery unscoped note"')[0]?.project).toBeNull();
    const design = store.projects().find((project) => project.path === realpathSync(designProject))!;
    store.upsertProject({ ...design, name: "course-builder" });
    ingestEvent(store, config, event({ kind: "note", project: "storefront", title: "historical app note", meta: { cwd: appPath } }));
    ingestEvent(store, config, event({ kind: "note", project: "storefront", title: "other historical app note", meta: { cwd: otherAppPath } }));
    ingestEvent(store, config, event({ kind: "note", project: "storefront", title: "ambiguous historical note" }));

    expect(Bun.spawnSync([
      "git", "-C", repo, "remote", "add", "origin", "https://github.com/acme/course-builder.git",
    ], { stdout: "ignore", stderr: "pipe" }).exitCode).toBe(0);
    expect(Bun.spawnSync([
      "git", "-C", otherRepo, "remote", "add", "origin", "https://github.com/else/other-builder.git",
    ], { stdout: "ignore", stderr: "pipe" }).exitCode).toBe(0);
    const second = await scanWorkspaces(store, config);
    expect(second.projects.filter((project) => project.name === "course-builder")).toHaveLength(3);
    expect(second.projects.filter((project) => project.name === "other-builder")).toHaveLength(2);
    expect(second.projects.find((project) => project.path === realpathSync(designProject))?.name).toBe("course-builder");
    expect(second.reattributedEvents).toBeGreaterThanOrEqual(6);
    expect(searchEvents(store, '"historical app note"')[0]?.project).toBe("course-builder");
    expect(searchEvents(store, '"other historical app note"')[0]?.project).toBe("other-builder");
    expect(searchEvents(store, '"ambiguous historical note"')[0]?.project).toBeNull();
    expect((await scanWorkspaces(store, config)).reattributedEvents).toBe(0);
    expect(ingestEvent(store, config, event({ kind: "note", title: "cwd signal", meta: { cwd: appPath } }), { dryRun: true }).event.project).toBe("course-builder");
    expect(ingestEvent(store, config, event({ kind: "note", project: "acme-storefront", title: "explicit package alias" }), { dryRun: true }).event.project).toBe("course-builder");
    expect(ingestEvent(store, config, event({ kind: "note", title: "acme-storefront release" }), { dryRun: true }).event.project).toBe("course-builder");

    store.upsertProject({ name: "one", path: join(home, "one"), domains: [], keywords: ["shared-signal"] });
    store.upsertProject({ name: "two", path: join(home, "two"), domains: [], keywords: ["shared-signal"] });
    store.upsertProject({ name: "shared-signal", path: join(home, "canonical"), domains: [], keywords: [] });
    expect(ingestEvent(store, config, event({ kind: "note", project: "shared-signal", title: "explicit canonical project" }), { dryRun: true }).event.project).toBe("shared-signal");
    expect(ingestEvent(store, config, event({ kind: "note", title: "shared-signal investigation" }), { dryRun: true }).event.project).toBeNull();
    store.close();
  });

  test("search, timeline, stats, and spool ingestion share the same corpus", () => {
    const home = tempHome();
    const store = new Store(home);
    const config = defaultConfig();
    const now = Math.floor(Date.now() / 1000);
    ingestEvent(store, config, event({ ts: now - 1200, title: "start deploy", text: "roomka deploy started", project: "roomka" }));
    ingestEvent(store, config, event({ ts: now - 1100, title: "deploy failed", text: "roomka edge deploy failed", project: "roomka" }));
    ingestEvent(store, config, event({ ts: now, source: "claude-code", kind: "agent_session", title: "fixed deploy", text: "roomka deploy fixed", project: "roomka" }));

    const prepared = ingestEvent(store, config, event({ ts: now + 10, title: "spooled note", text: "sk-proj-abcdefghijklmnopqrstuvwxyz123456 spooled" }), { dryRun: true });
    spoolEvent(home, prepared.event);
    const drained = drainSpool(store, config);
    expect(drained.inserted).toBe(1);
    expect(searchEvents(store, "deploy", { project: "roomka" }).length).toBe(3);
    expect(searchEvents(store, "deploy", { source: "claude-code" })).toHaveLength(1);
    expect(timeline(store, { since: now - 3600 }).length).toBe(2);
    expect(timeline(store, { since: now - 3600, source: "claude-code" }).flatMap((block) => block.events)).toHaveLength(1);
    expect(stats(store, { since: now - 3600, source: "claude-code" }).total).toBe(1);
    expect(stats(store, { since: now - 3600 }).bySource).toContainEqual({ source: "claude-code", count: 1 });
    expect(store.db.query("SELECT text FROM events WHERE title='spooled note'").get()).toEqual({ text: "<redacted:api-key> spooled" });
    writeFileSync(join(home, "spool", "recover.jsonl.processing"), `${JSON.stringify(event({ ts: now + 20, title: "recovered", text: "recovered after crash" }))}\n`);
    writeFileSync(join(home, "spool", "invalid.jsonl"), "{}\n");
    const recovered = drainSpool(store, config);
    expect(recovered.inserted).toBe(1);
    expect(recovered.rejected).toHaveLength(1);
    expect(searchEvents(store, "recovered after crash")).toHaveLength(1);
    expect(existsSync(join(home, "spool", "rejected", "invalid.jsonl"))).toBe(true);
    store.close();
  });

  // @lat: [[tests#Runtime Contract#Brief Contract]]
  test("brief compares equal windows with bounded evidence-backed candidates", () => {
    const home = tempHome();
    const store = new Store(home);
    const config = { ...defaultConfig(), enabledProviders: ["git"] };
    const now = Math.floor(Date.now() / 1000);
    ingestEvent(store, config, event({ ts: now - 5400, project: "alpha", title: "prior work", text: "prior work" }));
    const firstFailure = ingestEvent(store, config, event({
      ts: now - 900,
      source: "vercel",
      kind: "deploy",
      project: "alpha",
      title: "Deploy 101 failed",
      text: "build failed at compile",
      meta: { status: "failed" },
    }));
    const secondFailure = ingestEvent(store, config, event({
      ts: now - 300,
      source: "vercel",
      kind: "deploy",
      project: "alpha",
      title: "Deploy 102 failed",
      text: "build failed at compile again",
      meta: { status: "failed" },
    }));
    ingestEvent(store, config, event({
      ts: now - 100,
      source: "smer",
      kind: "x-observation",
      project: "alpha",
      title: "Derived observation",
      text: "must not feed the next brief",
    }));
    store.setSetting("daemon_heartbeat", String(now));
    store.setProviderState({ id: "git", adapter: "log-tail", enabled: true, healthy: true, lastRun: now, cursor: null, error: null });

    const brief = buildBrief(store, config, { since: now - 3600, now });
    expect(brief).toMatchObject({
      schemaVersion: 1,
      generatedAt: now,
      windows: {
        current: { since: now - 3600, until: now },
        previous: { since: now - 7200, until: now - 3600 },
      },
      totals: { current: 2, previous: 1, truncated: false },
    });
    expect(brief.deltas.projects).toContainEqual(expect.objectContaining({ key: "alpha", current: 2, previous: 1, status: "increased" }));
    expect(brief.failureSignals[0]).toMatchObject({ project: "alpha", source: "vercel", count: 2 });
    expect(brief.failureSignals[0]?.eventIds).toEqual([firstFailure.id, secondFailure.id]);
    expect(brief.outcomes.map((item) => item.id)).toEqual([secondFailure.id, firstFailure.id]);
    expect(brief.openLoopCandidates).toContainEqual(expect.objectContaining({ reason: "unresolved_failure", eventIds: [secondFailure.id] }));
    expect(brief.coverageCaveats).toEqual([]);
    expect(JSON.stringify(brief).length).toBeLessThan(50_000);
    expect(brief.projectSourceMatrix.length).toBeLessThanOrEqual(briefLimits().matrixRows);
    store.close();
  });
});

describe("providers, imports, setup, and CLI", () => {
  test("imports ChatGPT exports idempotently", () => {
    const home = tempHome();
    const path = join(home, "conversations.json");
    writeFileSync(path, JSON.stringify([{
      id: "conversation-1",
      title: "Fix a deploy",
      create_time: 1_784_000_000,
      mapping: {
        one: { message: { author: { role: "user" }, create_time: 1_784_000_000, content: { parts: ["Why did deploy fail?"] } } },
        two: { message: { author: { role: "assistant" }, create_time: 1_784_000_001, content: { parts: ["Inspect the build log."] } } },
      },
    }]));
    const store = new Store(home);
    const first = importChatGPT(store, defaultConfig(), path);
    const second = importChatGPT(store, defaultConfig(), path);
    expect(first.inserted).toBe(1);
    expect(second.duplicates).toBe(1);
    expect(searchEvents(store, "build log").length).toBe(1);
    const inbox = join(home, "imports", "chatgpt");
    mkdirSync(inbox, { recursive: true });
    writeFileSync(join(inbox, "conversations.json"), readFileSync(path));
    const inboxFirst = scanChatGPTInbox(store, defaultConfig());
    const inboxSecond = scanChatGPTInbox(store, defaultConfig());
    expect(inboxFirst.scanned).toBe(1);
    expect(inboxFirst.duplicates).toBe(1);
    expect(inboxSecond).toMatchObject({ scanned: 1, inserted: 0, duplicates: 0, warnings: [] });
    store.close();
  });

  // @lat: [[tests#Import And Setup#Claude Export Import]]
  test("imports a claude.ai export idempotently with one prompt event per human message", () => {
    const home = tempHome();
    const path = join(home, "conversations.json");
    writeFileSync(path, JSON.stringify([
      {
        uuid: "conv-1",
        name: "Pricing page critique",
        created_at: "2026-07-01T10:00:00.000Z",
        updated_at: "2026-07-01T10:30:00.000Z",
        chat_messages: [
          { uuid: "m1", sender: "human", created_at: "2026-07-01T10:00:00.000Z", text: "legacy text field", content: [{ type: "text", text: "Critique the toucan pricing table" }] },
          { uuid: "m2", sender: "assistant", created_at: "2026-07-01T10:01:00.000Z", content: [{ type: "tool_use", name: "search" }, { type: "text", text: "The middle tier lacks an anchor" }] },
          { uuid: "m3", sender: "human", created_at: "2026-07-01T10:20:00.000Z", text: "Now rewrite the macaw headline", content: [] },
        ],
      },
      { uuid: "conv-empty", name: "Untitled", created_at: "2026-07-02T10:00:00.000Z", chat_messages: [] },
    ]));
    const store = new Store(home);
    const first = importClaude(store, defaultConfig(), path);
    expect(first).toMatchObject({ conversations: 2, inserted: 1, duplicates: 0, messages: 3, prompts: 2 });
    expect(importClaude(store, defaultConfig(), path)).toMatchObject({ inserted: 0, duplicates: 1, prompts: 0 });
    const session = searchEvents(store, "anchor", { source: "claude" })[0];
    expect(session).toMatchObject({ kind: "agent_session", title: "Pricing page critique", ts: Date.parse("2026-07-01T10:30:00.000Z") / 1000 });
    const prompt = searchEvents(store, "macaw", { kind: "x-agent-prompt" })[0];
    expect(prompt).toMatchObject({ source: "claude", ts: Date.parse("2026-07-01T10:20:00.000Z") / 1000 });
    expect(prompt.meta).toMatchObject({ session_id: "conv-1", conversation_id: "conv-1" });

    const inbox = join(home, "imports", "claude");
    writeFileSync(join(inbox, "conversations.json"), readFileSync(path));
    expect(scanClaudeInbox(store, defaultConfig())).toMatchObject({ provider: "claude", scanned: 1, inserted: 0, duplicates: 1, warnings: [] });
    expect(BUILTIN_ADAPTERS.claude).toBe("import-inbox");
    store.close();
  });

  test("runs a declarative custom log-tail provider incrementally", async () => {
    const home = tempHome();
    const log = join(home, "source.jsonl");
    writeFileSync(log, `${JSON.stringify({ id: "one", timestamp: 1_784_000_000, action: "synced", project: "roomka", detail: "first" })}\n`);
    const providerDir = join(home, "providers", "local-tool");
    mkdirSync(providerDir, { recursive: true });
    writeFileSync(join(providerDir, "provider.toml"), `[provider.local-tool]\nadapter = "log-tail"\npath = ${JSON.stringify(log)}\ninterval = "1m"\ncursor = "id"\n\n[provider.local-tool.map]\nts = "{timestamp}"\nkind = "x-local-tool"\nproject = "{project}"\ntitle = "{action}"\ntext = "{action} {detail}"\n`);
    const config = { ...defaultConfig(), enabledProviders: [...defaultConfig().enabledProviders, "local-tool"] };
    const store = new Store(home);
    const first = await runProvider("local-tool", store, config);
    const second = await runProvider("local-tool", store, config);
    expect(first.inserted).toBe(1);
    expect(second.scanned).toBe(0);
    expect(searchEvents(store, "synced").length).toBe(1);
    store.close();
  });

  test("polls a declarative API provider and persists its cursor", async () => {
    const home = tempHome();
    const payload = JSON.stringify([{ id: "api-one", timestamp: 1_784_000_000, action: "published", project: "roomka" }]);
    const endpoint = `data:application/json,${encodeURIComponent(payload)}`;
    const providerDir = join(home, "providers", "api-tool");
    mkdirSync(providerDir, { recursive: true });
    writeFileSync(join(providerDir, "provider.toml"), `[provider.api-tool]\nadapter = "api-poll"\nendpoint = ${JSON.stringify(endpoint)}\ninterval = "1m"\ncursor = "id"\n\n[provider.api-tool.map]\nts = "{timestamp}"\nkind = "x-api-tool"\nproject = "{project}"\ntitle = "{action}"\ntext = "{action} from api"\n`);
    const config = { ...defaultConfig(), enabledProviders: [...defaultConfig().enabledProviders, "api-tool"] };
    const store = new Store(home);
    try {
      const first = await runProvider("api-tool", store, config);
      expect(first.inserted).toBe(1);
      expect(first.cursor).toBe("api-one");
      expect(store.providerState("api-tool")?.cursor).toBe("api-one");
      expect(searchEvents(store, "published from api")).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  test("disables an executable provider after five consecutive failures", async () => {
    const home = tempHome();
    const providerDir = join(home, "providers", "broken-tool");
    mkdirSync(providerDir, { recursive: true });
    writeFileSync(join(providerDir, "provider.toml"), `[provider.broken-tool]\nadapter = "executable"\ncommand = ["/bin/sh", "-c", "exit 7"]\ninterval = "1m"\n`);
    const config = { ...defaultConfig(), enabledProviders: [...defaultConfig().enabledProviders, "broken-tool"] };
    const store = new Store(home);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        await runProvider("broken-tool", store, config);
        throw new Error("provider unexpectedly succeeded");
      } catch (error) {
        expect(String(error)).toContain("executable exited 7");
      }
    }
    expect(store.providerState("broken-tool")).toMatchObject({ enabled: false, healthy: false, failures: 5 });
    store.close();
  });

  test("harvests bounded agent logs once and updates a completed session in place", () => {
    const home = tempHome();
    const logs = join(home, "logs");
    mkdirSync(logs, { recursive: true });
    const path = join(logs, "rollout-session-1.jsonl");
    writeFileSync(path, [
      JSON.stringify({ timestamp: "2026-07-14T08:00:00Z", session_id: "session-1", cwd: home, type: "user", message: { role: "user", content: [{ text: "Fix apex deploy" }] } }),
      JSON.stringify({ timestamp: "2026-07-14T08:10:00Z", session_id: "session-1", type: "assistant", message: { role: "assistant", content: [{ text: "Resolved the routing failure" }] } }),
    ].join("\n"));
    const old = new Date(Date.now() - 11 * 60_000);
    utimesSync(path, old, old);
    const store = new Store(home);
    store.upsertProject({ name: "agent-fixture", path: home, domains: [], keywords: ["fixture"] });
    const config = defaultConfig();
    const first = scanAgentLogs(store, config, "codex", [logs], (file) => file.endsWith(".jsonl"), 0);
    const second = scanAgentLogs(store, config, "codex", [logs], (file) => file.endsWith(".jsonl"), 0);
    expect(first.inserted).toBe(1);
    expect(second.inserted).toBe(0);
    expect(searchEvents(store, "routing failure")[0]?.project).toBe("agent-fixture");

    writeFileSync(path, `${readFileSync(path, "utf8")}\n${JSON.stringify({ timestamp: "2026-07-14T08:12:00Z", session_id: "session-1", type: "assistant", message: { role: "assistant", content: [{ text: "Shipped the final fix" }] } })}`);
    utimesSync(path, old, old);
    scanAgentLogs(store, config, "codex", [logs], (file) => file.endsWith(".jsonl"), 0);
    expect((store.db.query("SELECT count(*) AS count FROM events WHERE source='codex'").get() as { count: number }).count).toBe(1);
    expect(searchEvents(store, "final fix")).toHaveLength(1);
    store.close();
  });

  // @lat: [[tests#Provider Contracts#Session Archive]]
  test("archives quiet agent logs as exact private copies that outlive their source", async () => {
    const home = tempHome();
    const root = join(home, "agent", "sessions");
    mkdirSync(join(root, "project"), { recursive: true });
    const log = join(root, "project", "session-1.jsonl");
    const compressed = join(root, "rollout-2.jsonl.zst");
    const active = join(root, "project", "active.jsonl");
    const content = `${JSON.stringify({ type: "user", message: { role: "user", content: "Příliš žluťoučký kůň ".repeat(500) } })}\n`;
    writeFileSync(log, content);
    writeFileSync(compressed, zstdCompressSync(Buffer.from("already compressed")));
    writeFileSync(active, "still being written\n");
    const old = new Date(Date.now() - 11 * 60_000);
    utimesSync(log, old, old);
    utimesSync(compressed, old, old);
    const sources = [{ provider: "codex", root, matches: (path: string) => /\.jsonl(?:\.zst)?$/.test(path) }];

    const first = await archiveAgentLogs(home, { sources });
    expect(first).toMatchObject({ scanned: 2, inserted: 2, duplicates: 0, warnings: [] });
    const archivedLog = archivePathForSource(home, log, sources)!;
    expect(archivedLog).toBe(join(home, "archive", "codex", "sessions", "project", "session-1.jsonl.zst"));
    expect(zstdDecompressSync(readFileSync(archivedLog)).toString()).toBe(content);
    expect(statSync(archivedLog).size).toBeLessThan(Buffer.byteLength(content));
    expect(statSync(archivedLog).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(archivedLog)).mode & 0o777).toBe(0o700);
    const archivedCompressed = archivePathForSource(home, compressed, sources)!;
    expect(archivedCompressed.endsWith("rollout-2.jsonl.zst")).toBe(true);
    expect(readFileSync(archivedCompressed).equals(readFileSync(compressed))).toBe(true);
    expect(archivePathForSource(home, join(home, "elsewhere", "x.jsonl"), sources)).toBeNull();
    expect(archiveStatus(home, sources)).toMatchObject({ files: 2, pending: 0 });

    expect(await archiveAgentLogs(home, { sources })).toMatchObject({ inserted: 0, duplicates: 2 });

    const grown = `${content}${JSON.stringify({ type: "assistant", message: { role: "assistant", content: "done" } })}\n`;
    writeFileSync(log, grown);
    const later = new Date(old.getTime() + 5_000);
    utimesSync(log, later, later);
    expect(archiveStatus(home, sources).pending).toBe(1);
    expect(await archiveAgentLogs(home, { sources })).toMatchObject({ inserted: 1, duplicates: 1 });
    expect(zstdDecompressSync(readFileSync(archivedLog)).toString()).toBe(grown);

    rmSync(log);
    rmSync(compressed);
    expect(await archiveAgentLogs(home, { sources })).toMatchObject({ scanned: 0, inserted: 0 });
    expect(zstdDecompressSync(readFileSync(archivedLog)).toString()).toBe(grown);
    expect(existsSync(archivedCompressed)).toBe(true);
    expect(BUILTIN_ADAPTERS.archive).toBe("fs-archive");
    expect(defaultConfig().enabledProviders).toContain("archive");
  });

  // @lat: [[tests#Provider Contracts#Bounded Archive Sweep]]
  test("archive runs stop at the source-byte budget and converge across runs", async () => {
    const home = tempHome();
    const root = join(home, "agent", "projects");
    mkdirSync(root, { recursive: true });
    const old = new Date(Date.now() - 11 * 60_000);
    for (const name of ["a", "b", "c"]) {
      writeFileSync(join(root, `${name}.jsonl`), "0123456789");
      utimesSync(join(root, `${name}.jsonl`), old, old);
    }
    const sources = [{ provider: "claude-code", root, matches: (path: string) => path.endsWith(".jsonl") }];

    const first = await archiveAgentLogs(home, { sources, maxBytes: 15 });
    expect(first).toMatchObject({ scanned: 3, inserted: 2, duplicates: 0 });
    expect(first.warnings).toHaveLength(1);
    expect(first.warnings[0]).toContain("1 file(s) deferred");
    expect(archiveStatus(home, sources)).toMatchObject({ files: 2, pending: 1 });

    const second = await archiveAgentLogs(home, { sources, maxBytes: 1 });
    expect(second).toMatchObject({ inserted: 1, duplicates: 2, warnings: [] });
    expect(archiveStatus(home, sources)).toMatchObject({ files: 3, pending: 0 });
  });

  // @lat: [[tests#Provider Contracts#Prompt Index]]
  test("indexes every typed prompt from archived logs and skips injected text", async () => {
    const home = tempHome();
    const old = new Date(Date.now() - 11 * 60_000);
    const write = (path: string, rows: unknown[]): void => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
      utimesSync(path, old, old);
    };
    const claudeRoot = join(home, "agent", "projects");
    const claudeLog = join(claudeRoot, "slug", "session-a.jsonl");
    const user = (uuid: string, content: unknown, extra: Record<string, unknown> = {}) => ({
      type: "user", uuid, sessionId: "session-a", cwd: home, timestamp: "2026-07-14T08:00:00Z", message: { role: "user", content }, ...extra,
    });
    const claudeRows = [
      user("u1", "Plan the checkout migration"),
      user("u2", [{ type: "tool_result", content: "tool output mentioning zebra" }]),
      user("u3", "Skill body the harness injected", { isMeta: true }),
      user("u4", "<local-command-stdout>Set model</local-command-stdout>"),
      user("u5", "<command-message>review</command-message>\n<command-name>/review</command-name>\n<command-args>the billing diff</command-args>"),
      user("u6", "<command-name>/model</command-name>\n<command-args></command-args>"),
      user("u7", [{ type: "text", text: "<system-reminder>ignore me</system-reminder>Rename the flamingo helper" }]),
      user("u7b", "<hc from=\"t44\">Lead: another agent relaying work</hc>"),
      user("u7c", "<pasted_content id=\"52d8\">\n<hc from=\"t14\">verify: relayed through a paste</hc>\n</pasted_content id=\"52d8\">"),
      user("u7d", "<pasted_content id=\"77aa\">\nTypeError: quetzal is undefined\n</pasted_content id=\"77aa\">"),
      { type: "attachment", uuid: "u8", sessionId: "session-a", cwd: home, timestamp: "2026-07-14T08:05:00Z", attachment: { type: "queued_command", prompt: "also add a pelican test", origin: { kind: "human" } } },
      { type: "attachment", uuid: "u9", sessionId: "session-a", attachment: { type: "queued_command", prompt: "background task finished", origin: { kind: "task" } } },
      { type: "assistant", uuid: "a1", sessionId: "session-a", message: { role: "assistant", content: [{ type: "text", text: "\"type\":\"user\" appears in assistant prose" }] } },
    ];
    write(claudeLog, claudeRows);
    write(join(claudeRoot, "slug", "session-a", "subagents", "agent-1.jsonl"), [user("s1", "Subagent brief written by the agent", { isSidechain: true })]);

    const codexRoot = join(home, "agent", "sessions");
    write(join(codexRoot, "2026", "rollout-2026-07-14-codex-1.jsonl"), [
      { timestamp: "2026-07-14T09:00:00Z", type: "session_meta", payload: { id: "codex-1", cwd: home } },
      { timestamp: "2026-07-14T09:00:01Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "# AGENTS.md instructions for /repo" }, { type: "input_text", text: "<environment_context>\n<cwd>/repo</cwd>\n</environment_context>" }] } },
      { timestamp: "2026-07-14T09:00:02Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<image name=[Image #1]>" }, { type: "input_image", image_url: "data:image/png;base64,AAAA" }, { type: "input_text", text: "</image>" }, { type: "input_text", text: "<in-app-browser-context>tab state</in-app-browser-context>\n# Files mentioned by the user:\n## shot.png\n## My request for Codex:\nMatch the heron mockup" }] } },
      { timestamp: "2026-07-14T09:00:03Z", type: "response_item", payload: { type: "message", role: "developer", content: [{ type: "input_text", text: "developer note" }] } },
    ]);

    const cursorRoot = join(home, "agent", "cursor");
    write(join(cursorRoot, "proj", "agent-transcripts", "chat-1.jsonl"), [
      { role: "user", message: { content: [{ type: "text", text: "<user_query>\nTighten the ibis spacing\n</user_query>" }] } },
      { role: "assistant", message: { content: [{ type: "text", text: "Done" }] } },
    ]);

    const sources = [
      { provider: "claude-code", root: claudeRoot, matches: (path: string) => path.endsWith(".jsonl") },
      { provider: "codex", root: codexRoot, matches: (path: string) => path.endsWith(".jsonl") },
      { provider: "cursor", root: cursorRoot, matches: (path: string) => path.endsWith(".jsonl") },
    ];
    const store = new Store(home);
    store.upsertProject({ name: "prompt-fixture", path: home, domains: [], keywords: [] });
    const config = defaultConfig();
    await archiveAgentLogs(home, { sources });

    const bounded = await indexAgentPrompts(store, config, { sources, maxBytes: 1 });
    expect(bounded).toMatchObject({ scanned: 3, inserted: 5 });
    expect(bounded.warnings[0]).toContain("2 file(s) deferred");
    const first = await indexAgentPrompts(store, config, { sources });
    expect(first).toMatchObject({ scanned: 3, inserted: 2, warnings: [] });

    const prompts = store.db
      .query("SELECT source, title, project, meta FROM events WHERE kind = 'x-agent-prompt' ORDER BY source, id")
      .all() as Array<{ source: string; title: string; project: string | null; meta: string }>;
    expect(prompts.map((row) => `${row.source}: ${row.title}`)).toEqual([
      "claude-code: Plan the checkout migration",
      "claude-code: /review the billing diff",
      "claude-code: Rename the flamingo helper",
      "claude-code: <pasted_content id=\"77aa\"> TypeError: quetzal is undefined </pasted_content id=\"77aa\">",
      "claude-code: also add a pelican test",
      "codex: Match the heron mockup",
      "cursor: Tighten the ibis spacing",
    ]);
    expect(prompts.every((row) => row.project === "prompt-fixture" || row.source === "cursor")).toBe(true);
    expect(JSON.parse(prompts[0].meta)).toMatchObject({ session_id: "session-a", cwd: home, jsonl_path: claudeLog });
    expect(JSON.parse(prompts[5].meta).session_id).toBe("codex-1");
    expect(searchEvents(store, "flamingo", { kind: "x-agent-prompt" })).toHaveLength(1);
    expect(searchEvents(store, "zebra")).toHaveLength(0);

    expect(await indexAgentPrompts(store, config, { sources })).toMatchObject({ scanned: 3, inserted: 0, duplicates: 0 });
    write(claudeLog, [...claudeRows, user("u10", "Ship the kingfisher fix")]);
    const later = new Date(old.getTime() + 5_000);
    utimesSync(claudeLog, later, later);
    await archiveAgentLogs(home, { sources });
    expect(await indexAgentPrompts(store, config, { sources })).toMatchObject({ inserted: 1, duplicates: 5 });
    store.close();
  });

  // @lat: [[tests#Provider Contracts#Subagent Log Isolation]]
  test("keeps Claude subagent logs from replacing their parent session", () => {
    const home = tempHome();
    const logs = join(home, "projects", "slug");
    mkdirSync(join(logs, "parent", "subagents"), { recursive: true });
    const row = (text: string) => JSON.stringify({ timestamp: "2026-07-14T08:00:00Z", sessionId: "parent", type: "user", message: { role: "user", content: text } });
    const old = new Date(Date.now() - 11 * 60_000);
    for (const [path, text] of [
      [join(logs, "parent.jsonl"), "Parent asked about ospreys"],
      [join(logs, "parent", "subagents", "agent-1.jsonl"), "Subagent searched for herons"],
    ]) {
      writeFileSync(path, row(text));
      utimesSync(path, old, old);
    }
    const store = new Store(home);
    const result = scanAgentLogs(store, defaultConfig(), "claude-code", [join(home, "projects")], isClaudeSessionLog, 0);
    expect(result.inserted).toBe(1);
    expect(searchEvents(store, "ospreys")).toHaveLength(1);
    expect(searchEvents(store, "herons")).toHaveLength(0);
    store.close();
  });

  // @lat: [[tests#Provider Contracts#Unreadable Browser History]]
  test("fails the browser provider when no history file can be read", () => {
    const home = tempHome();
    const history = join(home, "History");
    writeFileSync(history, "locked");
    chmodSync(history, 0o000);
    const store = new Store(home);
    expect(() => scanBrowsers(store, defaultConfig(), [history])).toThrow(/No browser history could be read.*Full Disk Access/);
    expect(scanBrowsers(store, defaultConfig(), [join(home, "missing")]).warnings).toEqual([]);
    store.close();
  });

  // @lat: [[tests#Runtime Contract#Capture Staleness]]
  test("doctor flags an enabled provider that stopped producing events", () => {
    const home = tempHome();
    const store = new Store(home);
    const config = { ...defaultConfig(), enabledProviders: ["shell", "git", "figma"] };
    const now = Math.floor(Date.now() / 1000);
    const insert = (source: string, kind: string, count: number, ts: number): void => {
      for (let index = 0; index < count; index += 1) {
        store.insertEvent({ ts: ts + index, source, kind: kind as "shell_cmd", project: null, title: `${source} ${index}`, text: "", meta: {} });
      }
    };
    insert("shell", "shell_cmd", 25, now - 40 * 86400);
    insert("git", "git_commit", 25, now - 3600);
    insert("figma", "x-figma-file", 3, now - 40 * 86400);
    insert("browser", "browser_visit", 25, now - 40 * 86400);
    const check = doctor(store, config).checks.find((item) => item.id === "capture-staleness")!;
    expect(check.status).toBe("warn");
    expect((check.details as Array<{ id: string }>).map((item) => item.id)).toEqual(["shell"]);
    store.close();
  });

  // @lat: [[tests#Provider Contracts#Bounded Agent Artifacts]]
  test("bounds multibyte agent summaries by UTF-8 bytes", () => {
    const home = tempHome();
    const logs = join(home, "logs");
    mkdirSync(logs, { recursive: true });
    const path = join(logs, "unicode-session.jsonl");
    writeFileSync(path, JSON.stringify({
      timestamp: "2026-07-29T12:00:00Z",
      session_id: "unicode-session",
      type: "user",
      message: { role: "user", content: [{ text: `Review this ${"🧠".repeat(40_000)}` }] },
    }));
    const old = new Date(Date.now() - 11 * 60_000);
    utimesSync(path, old, old);

    const store = new Store(home);
    const result = scanAgentLogs(store, defaultConfig(), "claude-code", [logs], (file) => file.endsWith(".jsonl"), 0);
    const captured = timeline(store, { since: 1, source: "claude-code" }).flatMap((block) => block.events)[0];
    expect(result).toMatchObject({ scanned: 1, inserted: 1, warnings: [] });
    expect(Buffer.byteLength(captured.text)).toBeLessThanOrEqual(64 * 1024);
    expect(captured.meta).toMatchObject({ truncated: true, summarized: true });
    store.close();
  });

  // @lat: [[tests#Provider Contracts#Agent Artifact Failure Isolation]]
  test("isolates one unreadable agent artifact without wedging the provider", () => {
    const home = tempHome();
    const logs = join(home, "logs");
    mkdirSync(logs, { recursive: true });
    const bad = join(logs, "a-bad.jsonl");
    const good = join(logs, "b-good.jsonl");
    writeFileSync(bad, "{}");
    writeFileSync(good, JSON.stringify({
      timestamp: "2026-07-29T12:00:00Z",
      session_id: "good-session",
      type: "user",
      message: { role: "user", content: [{ text: "Healthy artifact survived" }] },
    }));
    const old = new Date(Date.now() - 11 * 60_000);
    utimesSync(bad, old, old);
    utimesSync(good, old, old);

    const store = new Store(home);
    const result = scanAgentLogs(store, defaultConfig(), "claude-code", [logs], (file) => {
      if (file === bad) throw new Error("fixture artifact failure");
      return file.endsWith(".jsonl");
    }, 0);
    expect(result).toMatchObject({ scanned: 1, inserted: 1 });
    expect(result.warnings).toContain(`${bad}: fixture artifact failure`);
    expect(searchEvents(store, '"Healthy artifact survived"')).toHaveLength(1);
    store.close();
  });

  test("harvests Cursor JSONL and plain-text transcripts with project attribution", () => {
    const home = tempHome();
    const project = join(home, "cursor-project");
    const slug = project.replace(/^\/+/, "").replaceAll("/", "-");
    const cursorRoot = join(home, "cursor");
    const logs = join(cursorRoot, slug, "agent-transcripts");
    const nestedLogs = join(logs, "session-jsonl");
    mkdirSync(nestedLogs, { recursive: true });
    const jsonl = join(nestedLogs, "session-jsonl.jsonl");
    const plain = join(logs, "session-plain.txt");
    const historyRoot = join(home, "history");
    const historyIndex = join(historyRoot, "saved-file", "entries.json");
    const editedPath = join(project, "src", "editor-context.ts");
    writeFileSync(jsonl, [
      JSON.stringify({ role: "user", message: { content: [{ type: "text", text: "Repair Cursor indexing" }] } }),
      JSON.stringify({ role: "assistant", message: { content: [
        { type: "text", text: "I will inspect the current collector" },
        { type: "tool", name: "Read", input: { path: join(project, "src", "collector.ts"), limit: 200 } },
        { type: "tool", name: "StrReplace", input: { path: join(project, "src", "collector.ts"), old_string: "diffbodymarker", new_string: "replacement" } },
      ] } }),
      JSON.stringify({ role: "user", message: { content: [{ type: "text", text: "Also retain the final verification" }] } }),
      JSON.stringify({ role: "assistant", message: { content: [
        { type: "text", text: "Updated the transcript collector and verified the result" },
        { type: "tool", name: "Shell", input: { command: "bun test", description: "Run tests" } },
      ] } }),
      JSON.stringify({ type: "run", status: "completed" }),
      JSON.stringify({ type: "tool", status: "failed", error: "A recoverable fixture failure" }),
    ].join("\n"));
    writeFileSync(plain, "User:\nInvestigate the legacy transcript\n\nAssistant:\nLegacy transcript captured\n");
    mkdirSync(dirname(historyIndex), { recursive: true });
    writeFileSync(historyIndex, JSON.stringify({
      version: 1,
      resource: pathToFileURL(editedPath).href,
      entries: [{ id: "edit-1.ts", timestamp: Date.now() - 12 * 60_000 }],
    }));
    const old = new Date(Date.now() - 11 * 60_000);
    utimesSync(jsonl, old, old);
    utimesSync(plain, old, old);
    const store = new Store(home);
    store.upsertProject({ name: "cursor-project", path: project, domains: [], keywords: [] });
    const result = scanCursor(store, defaultConfig(), 0, [cursorRoot], [historyRoot]);
    expect(result.inserted).toBe(3);
    const cursorEvent = searchEvents(store, "Cursor indexing")[0];
    expect(cursorEvent?.project).toBe("cursor-project");
    expect(cursorEvent?.text).toContain("Also retain the final verification");
    expect(cursorEvent?.text).toContain("Changed files:");
    expect(cursorEvent?.text).toContain("bun test");
    expect(cursorEvent?.text).toContain("A recoverable fixture failure");
    expect(cursorEvent?.meta).toMatchObject({
      user_turns: 2,
      assistant_turns: 2,
      error_rows: 1,
      tool_counts: { Read: 1, Shell: 1, StrReplace: 1 },
      changed_files: [join(project, "src", "collector.ts")],
    });
    expect(searchEvents(store, "transcript collector")).toHaveLength(1);
    expect(searchEvents(store, "Legacy transcript captured")).toHaveLength(1);
    const editEvent = searchEvents(store, '"editor-context"')[0];
    expect(editEvent).toMatchObject({ source: "cursor", kind: "x-file-edit", project: "cursor-project" });
    expect(editEvent?.meta).toMatchObject({
      relative_path: join("src", "editor-context.ts"),
      extension: ".ts",
      editor: "cursor",
      content_captured: false,
    });
    expect(searchEvents(store, "diffbodymarker")).toHaveLength(0);
    store.close();
  });

  // @lat: [[tests#Provider Contracts#Slack User Context]]
  test("polls accessible Slack user conversations with authors, threads, and pagination", async () => {
    const home = tempHome();
    const store = new Store(home);
    const config = defaultConfig();
    config.cloud.slack = { endpoint: "https://slack.test/api", token_type: "user" };
    const now = Math.floor(Date.now() / 1000);
    const threadTs = `${now - 20}.000001`;
    let requestedTypes = "";
    let usersListAttempts = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("users.list")) {
        usersListAttempts += 1;
        if (usersListAttempts === 1) {
          return Response.json({ ok: false, error: "ratelimited" }, { status: 429, headers: { "retry-after": "0" } });
        }
        return Response.json({
          ok: true,
          members: [
            { id: "U1", profile: { display_name: "Ada" } },
            { id: "U2", profile: { real_name: "Lin" } },
          ],
          response_metadata: { next_cursor: "" },
        });
      }
      if (url.pathname.endsWith("conversations.list")) {
        requestedTypes = url.searchParams.get("types") || "";
        return Response.json({
          ok: true,
          channels: [
            { id: "C1", name: "engineering", is_member: false },
            { id: "G1", name: "leadership", is_private: true, is_member: true },
            { id: "D1", is_im: true, user: "U2" },
          ],
          response_metadata: { next_cursor: "" },
        });
      }
      if (url.pathname.endsWith("conversations.replies")) {
        return Response.json({
          ok: true,
          messages: [
            { ts: threadTs, user: "U1", text: "Review the provider pagination" },
            { ts: `${now - 5}.000005`, thread_ts: threadTs, user: "U2", text: "Thread context is captured" },
          ],
          response_metadata: { next_cursor: "" },
        });
      }
      const channel = url.searchParams.get("channel");
      if (channel === "G1") {
        return Response.json({
          ok: true,
          messages: [{ ts: `${now - 15}.000003`, user: "U1", text: "Private launch context" }],
          response_metadata: { next_cursor: "" },
        });
      }
      if (channel === "D1") {
        return Response.json({
          ok: true,
          messages: [{ ts: `${now - 12}.000004`, user: "U2", text: "Direct follow up" }],
          response_metadata: { next_cursor: "" },
        });
      }
      const secondPage = url.searchParams.get("cursor") === "page-2";
      return Response.json({
        ok: true,
        messages: secondPage
          ? [{ ts: `${now - 10}.000002`, user: "U2", text: "Shipped the Slack collector" }]
          : [{
            ts: threadTs,
            user: "U1",
            text: "Review the provider pagination <https://example.test/plan|plan>",
            reply_count: 1,
            reactions: [{ name: "eyes", count: 2 }],
          }],
        response_metadata: { next_cursor: secondPage ? "" : "page-2" },
      });
    }) as typeof fetch;
    try {
      const first = await pollSlack(store, config, "xoxp-test-token");
      store.setProviderState({ id: "slack", adapter: "api-poll", enabled: true, healthy: true, lastRun: now, cursor: first.cursor || null, error: null });
      const second = await pollSlack(store, config, "xoxp-test-token");
      expect(requestedTypes).toBe("public_channel,private_channel,im,mpim");
      expect(usersListAttempts).toBe(3);
      expect(first).toMatchObject({ scanned: 5, inserted: 5 });
      expect(second.duplicates).toBe(5);
      expect(JSON.parse(first.cursor || "{}")).toEqual({
        C1: `${now - 5}.000005`,
        G1: `${now - 15}.000003`,
        D1: `${now - 12}.000004`,
      });
      expect(searchEvents(store, "Slack collector")).toHaveLength(1);
      expect(searchEvents(store, '"Private launch context"')[0]).toMatchObject({
        meta: { channel: "leadership", channel_type: "private_channel", user_name: "Ada" },
      });
      expect(searchEvents(store, '"Direct follow up"')[0]?.title).toContain("@Lin · Lin");
      expect(searchEvents(store, '"Thread context is captured"')[0]).toMatchObject({
        meta: { channel: "engineering", thread_ts: threadTs, is_thread_reply: true, user_name: "Lin" },
      });
      expect(searchEvents(store, '"provider pagination"')[0]).toMatchObject({
        meta: { reactions: [{ name: "eyes", count: 2 }], links: ["https://example.test/plan"] },
      });
    } finally {
      globalThis.fetch = originalFetch;
      store.close();
    }
  });

  // @lat: [[tests#Provider Contracts#Bounded Slack Sweep]]
  test("advances Slack coverage in bounded conversation batches", async () => {
    const home = tempHome();
    const store = new Store(home);
    const config = defaultConfig();
    config.cloud.slack = { endpoint: "https://slack.test/api", token_type: "user" };
    const conversations = Array.from({ length: 55 }, (_, index) => ({
      id: `C${String(index).padStart(2, "0")}`,
      name: `channel-${index}`,
    }));
    let historyRequests = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("users.list")) {
        return Response.json({ ok: true, members: [], response_metadata: { next_cursor: "" } });
      }
      if (url.pathname.endsWith("conversations.list")) {
        return Response.json({ ok: true, channels: conversations, response_metadata: { next_cursor: "" } });
      }
      historyRequests += 1;
      return Response.json({ ok: true, messages: [], response_metadata: { next_cursor: "" } });
    }) as typeof fetch;
    try {
      const first = await pollSlack(store, config, "xoxp-test-token");
      expect(Object.keys(JSON.parse(first.cursor || "{}"))).toHaveLength(50);
      expect(first.warnings).toHaveLength(1);
      store.setProviderState({
        id: "slack",
        adapter: "api-poll",
        enabled: true,
        healthy: true,
        lastRun: Math.floor(Date.now() / 1000),
        cursor: first.cursor || null,
        error: null,
      });
      const second = await pollSlack(store, config, "xoxp-test-token");
      expect(Object.keys(JSON.parse(second.cursor || "{}"))).toHaveLength(55);
      expect(historyRequests).toBe(55);
    } finally {
      globalThis.fetch = originalFetch;
      store.close();
    }
  });

  test("lists Cursor, Figma, assets, and Slack as built-in providers", () => {
    expect(BUILTIN_ADAPTERS).toMatchObject({ cursor: "log-tail", figma: "json-poll", assets: "fs-scan", slack: "api-poll" });
    expect(defaultConfig().enabledProviders).toContain("cursor");
    expect(defaultConfig().enabledProviders).toContain("figma");
    expect(defaultConfig().enabledProviders).toContain("assets");
    expect(defaultConfig().enabledProviders).not.toContain("slack");
  });

  test("tails each browser profile with an independent cursor and drops denied domains", () => {
    const home = tempHome();
    const history = join(home, "History");
    const browser = new Database(history, { create: true });
    browser.exec("CREATE TABLE urls(id INTEGER PRIMARY KEY, url TEXT, title TEXT, last_visit_time INTEGER)");
    const now = Math.floor(Date.now() / 1000);
    const chromiumTime = (now + 11_644_473_600) * 1_000_000;
    browser.query("INSERT INTO urls(url, title, last_visit_time) VALUES (?, ?, ?)").run("https://docs.example.com/deploy", "Deploy docs", chromiumTime);
    browser.query("INSERT INTO urls(url, title, last_visit_time) VALUES (?, ?, ?)").run("https://bank.test/account", "Private account", chromiumTime + 1);
    browser.close();
    const store = new Store(home);
    const config = { ...defaultConfig(), browserDenylist: ["bank.test"] };
    const first = scanBrowsers(store, config, [history]);
    store.setProviderState({ id: "browser", adapter: "sqlite-tail", enabled: true, healthy: true, lastRun: now, cursor: first.cursor || null, error: null });
    const second = scanBrowsers(store, config, [history]);
    expect(first.scanned).toBe(2);
    expect(first.inserted).toBe(1);
    expect(second.scanned).toBe(0);
    expect(searchEvents(store, "Deploy docs")).toHaveLength(1);
    expect(searchEvents(store, "Private account")).toHaveLength(0);
    store.close();
  });

  test("captures Figma desktop edit markers without transient or signed metadata", () => {
    const home = tempHome();
    const settings = join(home, "figma-settings.json");
    const now = Math.floor(Date.now() / 1000);
    const writeSettings = (editedAt: number): void => {
      writeFileSync(settings, JSON.stringify({
        windows: [{
          tabs: [{
            path: "/file/fixture-key/Product-Screens",
            params: "?node-id=12-34&viewport=private&t=session-token",
            title: "Product screens",
            editorType: "design",
            createdAt: (now - 3600) * 1000,
            editedAt,
            lastViewedAt: now * 1000,
            isDiscarded: false,
            thumbnail: { url: "https://signed.example.test/private?signature=secret" },
          }],
        }],
      }));
    };
    writeSettings((now - 60) * 1000);
    const store = new Store(home);
    const first = scanFigma(store, defaultConfig(), settings, now - 86400);
    store.setProviderState({ id: "figma", adapter: "json-poll", enabled: true, healthy: true, lastRun: now, cursor: first.cursor || null, error: null });
    expect(first.inserted).toBe(1);
    expect(scanFigma(store, defaultConfig(), settings, now - 86400).scanned).toBe(0);

    writeSettings(now * 1000);
    const second = scanFigma(store, defaultConfig(), settings, now - 86400);
    expect(second.inserted).toBe(1);
    const rows = searchEvents(store, "Product screens");
    expect(rows).toHaveLength(2);
    expect(rows[0]?.meta).toMatchObject({
      url: "https://www.figma.com/file/fixture-key/Product-Screens?node-id=12-34",
      node_id: "12-34",
      has_thumbnail: true,
      activity_basis: "desktop-edited-at",
    });
    expect(JSON.stringify(rows[0]?.meta)).not.toContain("session-token");
    expect(JSON.stringify(rows[0]?.meta)).not.toContain("signed.example.test");

    writeFileSync(settings, JSON.stringify({ windows: "changed" }));
    expect(scanFigma(store, defaultConfig(), settings).warnings[0]).toContain("private schema may have changed");
    store.close();
  });

  // @lat: [[tests#Provider Contracts#Local Asset Saves]]
  test("captures image save metadata without reading image content", () => {
    const home = tempHome();
    const project = join(home, "Developer", "badass.dev");
    mkdirSync(project, { recursive: true });
    const image = join(project, "hero-export@2x.png");
    writeFileSync(image, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+X1nKAAAAAElFTkSuQmCC", "base64"));
    const now = Math.floor(Date.now() / 1000);
    const store = new Store(home);
    store.upsertProject({ name: "false-positive", path: join(home, "unrelated", "very-long-project-path"), domains: [], keywords: ["eve"] });
    store.upsertProject({ name: "asset-project", path: join(home, "unrelated"), domains: [], keywords: ["badass"] });
    const config = { ...defaultConfig(), devRoots: [home] };
    const first = scanAssets(store, config, now - 60, [image]);
    const second = scanAssets(store, config, now - 60, [image]);
    expect(first).toMatchObject({ scanned: 1, inserted: 1 });
    expect(second).toMatchObject({ scanned: 1, duplicates: 1 });
    const saved = searchEvents(store, '"hero-export"')[0];
    expect(saved).toMatchObject({ source: "assets", kind: "x-asset-save", project: "asset-project" });
    expect(saved?.meta).toMatchObject({ cwd: project, count: 1, files: ["hero-export@2x.png"], extensions: { ".png": 1 }, content_captured: false, activity_basis: "filesystem-mtime" });
    expect(saved?.title).toContain("hero-export at 2x.png");
    expect(saved?.text).not.toContain("iVBOR");
    store.close();
  });

  // @lat: [[tests#Provider Contracts#Asset Burst Collapse]]
  test("collapses asset saves into one event per project and hour", () => {
    const home = tempHome();
    const project = join(home, "Developer", "sticker-shop");
    const loose = join(home, "Developer", "scratch");
    const store = new Store(home);
    store.upsertProject({ name: "sticker-shop", path: project, domains: [], keywords: [] });
    const config = { ...defaultConfig(), devRoots: [home] };
    const hour = Math.floor(Date.now() / 1000 / 3600) * 3600;
    const save = (path: string, at: number, content = "png"): string => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content);
      utimesSync(path, at, at);
      return path;
    };
    const burst = [
      ...Array.from({ length: 60 }, (_, index) => save(join(project, "public", "icons", `icon-${String(index).padStart(2, "0")}.svg`), hour - 7200 + index)),
      save(join(project, "out", "frames", "frame-001.png"), hour - 7200 + 90),
    ];
    const nextHour = save(join(project, "public", "hero.png"), hour - 3600 + 5);
    const unattributed = [save(join(loose, "a.png"), hour - 7200 + 10), save(join(loose, "b.png"), hour - 7200 + 20)];
    const all = [...burst, nextHour, ...unattributed];

    const first = scanAssets(store, config, hour - 7200, all);
    expect(first).toMatchObject({ scanned: 64, inserted: 3, duplicates: 0 });
    expect(scanAssets(store, config, hour - 7200, all)).toMatchObject({ scanned: 64, inserted: 0, duplicates: 3 });

    const events = store.db
      .query("SELECT title, ts, project, text, meta FROM events WHERE source = 'assets' ORDER BY title")
      .all() as Array<{ title: string; ts: number; project: string | null; text: string; meta: string }>;
    expect(events.map((row) => row.title)).toEqual(["Saved 2 assets in scratch", "Saved 61 assets in sticker-shop", "Saved asset: hero.png"]);
    const collapsed = events[1];
    expect(collapsed).toMatchObject({ project: "sticker-shop", ts: hour - 7200 + 90 });
    const meta = JSON.parse(collapsed.meta);
    expect(meta).toMatchObject({ cwd: project, count: 61, bytes: 183, directories: 2, extensions: { ".svg": 60, ".png": 1 }, truncated: true, first_saved_at: hour - 7200, last_saved_at: hour - 7200 + 90 });
    expect(meta.files).toHaveLength(50);
    expect(meta.files[0]).toBe("out/frames/frame-001.png");
    expect(collapsed.text).toContain("and 11 more");
    expect(searchEvents(store, '"icon-59"')).toHaveLength(1);

    save(join(project, "public", "icons", "icon-late.svg"), hour - 7200 + 300);
    const grown = scanAssets(store, config, hour - 7200, [...all, join(project, "public", "icons", "icon-late.svg")]);
    expect(grown).toMatchObject({ inserted: 0, duplicates: 3 });
    const rows = store.db.query("SELECT title FROM events WHERE source = 'assets' ORDER BY title").all() as Array<{ title: string }>;
    expect(rows.map((row) => row.title)).toEqual(["Saved 2 assets in scratch", "Saved 62 assets in sticker-shop", "Saved asset: hero.png"]);
    scanAssets(store, config, hour - 7200, burst.slice(0, 10));
    expect((store.db.query("SELECT title FROM events WHERE source = 'assets' AND project = 'sticker-shop' ORDER BY ts LIMIT 1").get() as { title: string }).title).toBe("Saved 62 assets in sticker-shop");
    store.close();
  });

  test("backfills shell history and git reflog with project evidence", () => {
    const home = tempHome();
    const history = join(home, ".zsh_history");
    const now = Math.floor(Date.now() / 1000);
    writeFileSync(history, `: ${now}:0;bun test\n`);
    const repo = join(home, "repo");
    mkdirSync(repo, { recursive: true });
    expect(Bun.spawnSync(["git", "init", repo], { stdout: "ignore", stderr: "pipe" }).exitCode).toBe(0);
    writeFileSync(join(repo, "README.md"), "fixture\n");
    Bun.spawnSync(["git", "-C", repo, "add", "README.md"]);
    expect(Bun.spawnSync(["git", "-C", repo, "-c", "user.name=smer test", "-c", "user.email=smer@example.test", "commit", "-m", "initial fixture"], { stdout: "ignore", stderr: "pipe" }).exitCode).toBe(0);
    const store = new Store(home);
    store.upsertProject({ name: "fixture", path: repo, domains: [], keywords: ["fixture"] });
    const config = defaultConfig();
    expect(importZshHistory(store, config, history, now - 60).inserted).toBe(1);
    expect(scanGit(store, config, now - 60).inserted).toBeGreaterThan(0);
    expect(searchEvents(store, "initial fixture")[0]?.project).toBe("fixture");
    store.close();
  });

  // @lat: [[tests#Provider Contracts#Git Working State]]
  test("git working state emits metadata only when the state changes", () => {
    const home = tempHome();
    const repo = join(home, "state-repo");
    mkdirSync(repo, { recursive: true });
    expect(Bun.spawnSync(["git", "init", repo], { stdout: "ignore", stderr: "pipe" }).exitCode).toBe(0);
    writeFileSync(join(repo, "README.md"), "clean\n");
    Bun.spawnSync(["git", "-C", repo, "add", "README.md"]);
    expect(Bun.spawnSync(["git", "-C", repo, "-c", "user.name=smer test", "-c", "user.email=smer@example.test", "commit", "-m", "initial"], { stdout: "ignore", stderr: "pipe" }).exitCode).toBe(0);
    const store = new Store(home);
    store.upsertProject({ name: "state-repo", path: repo, domains: [], keywords: ["state-repo"] });
    const config = defaultConfig();

    expect(scanGitWorkingState(store, config)).toMatchObject({ scanned: 1, inserted: 1, duplicates: 0 });
    expect(scanGitWorkingState(store, config)).toMatchObject({ scanned: 1, inserted: 0, duplicates: 1 });
    writeFileSync(join(repo, "README.md"), "dirty\n");
    expect(scanGitWorkingState(store, config)).toMatchObject({ scanned: 1, inserted: 1, duplicates: 0 });

    const rows = store.db.query("SELECT meta FROM events WHERE kind = 'x-git-state' ORDER BY id").all() as Array<{ meta: string }>;
    expect(rows).toHaveLength(2);
    expect(JSON.parse(rows[0].meta)).toMatchObject({ dirty_files: 0, content_captured: false, schema_version: 1 });
    expect(JSON.parse(rows[1].meta)).toMatchObject({ dirty_files: 1, content_captured: false, schema_version: 1 });
    expect(rows.join(" ")).not.toContain("dirty\\n");
    store.close();
  });

  // @lat: [[tests#Provider Contracts#Bounded Git Sweep]]
  test("daemon git scans advance through a bounded round-robin project sweep", () => {
    const home = tempHome();
    const store = new Store(home);
    for (let index = 0; index < 4; index += 1) {
      const name = `repo-${index}`;
      const repo = join(home, name);
      mkdirSync(repo, { recursive: true });
      expect(Bun.spawnSync(["git", "init", repo], { stdout: "ignore", stderr: "pipe" }).exitCode).toBe(0);
      writeFileSync(join(repo, "README.md"), `${name}\n`);
      Bun.spawnSync(["git", "-C", repo, "add", "README.md"]);
      expect(Bun.spawnSync([
        "git", "-C", repo, "-c", "user.name=smer test", "-c", "user.email=smer@example.test",
        "commit", "-m", `initial ${name}`,
      ], { stdout: "ignore", stderr: "pipe" }).exitCode).toBe(0);
      store.upsertProject({ name, path: repo, domains: [], keywords: [name] });
    }

    for (const count of [2, 4]) {
      expect(scanGit(store, defaultConfig())).toMatchObject({
        provider: "git",
        scanned: 4,
        inserted: 4,
        cursor: "per-project-v1",
      });
      expect(store.setting("git_scan_index")).toBe(String(count === 4 ? 0 : 2));
      expect(store.db.query("SELECT COUNT(*) AS count FROM events WHERE kind = 'x-git-state'").get()).toEqual({ count });
    }
    store.close();
  });

  test("setup installs agent files without touching launchd or zsh when opted out", async () => {
    const home = tempHome();
    const root = join(home, "workspace");
    mkdirSync(join(root, "sample", ".git"), { recursive: true });
    const store = new Store(home);
    const result = await setup(store, { devRoots: [root], launchd: false, backfill: false, installShell: false, agentHome: home });
    expect(result.launchAgent).toBeNull();
    expect(result.shellHook.installed).toBe(false);
    expect(result.agentGuidance.map((item) => item.action)).toEqual(["created", "created"]);
    expect(await Bun.file(join(home, "commands", "mine.md")).exists()).toBe(true);
    expect(await Bun.file(join(home, "commands", "digest.md")).text()).toContain("smer brief --since 1d --json");
    expect(lstatSync(join(home, "commands", "digest.md")).isSymbolicLink()).toBe(true);
    expect(loadConfig(home).devRoots).toEqual([root]);
    expect(store.providerState("workspace")).toMatchObject({ adapter: "fs-scan", healthy: true });
    const health = doctor(store, loadConfig(home));
    expect(health.healthy).toBe(true);
    store.close();
  });

  // @lat: [[tests#Verification#Import And Setup#Global Agent Guidance]]
  test("global agent guidance is scoped, non-destructive, and idempotent", () => {
    const home = tempHome();
    const codex = join(home, ".codex", "AGENTS.md");
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(codex, "# My instructions\n\nKeep this.\n");

    expect(installGlobalAgentGuidance(home).map((item) => item.action)).toEqual(["added", "created"]);
    expect(readFileSync(codex, "utf8")).toContain("Keep this.");
    expect(readFileSync(codex, "utf8")).toContain("When unsure whether recent context matters, check smer.");
    expect(readFileSync(join(home, ".claude", "CLAUDE.md"), "utf8")).toContain("Use the `read-slack` skill");
    expect(installGlobalAgentGuidance(home).map((item) => item.action)).toEqual(["unchanged", "unchanged"]);

    const customized = readFileSync(codex, "utf8").replace("Keep retrieval narrow", "Keep retrieval extremely narrow");
    writeFileSync(codex, customized);
    expect(installGlobalAgentGuidance(home)[0].action).toBe("updated");
    expect(readFileSync(codex, "utf8")).toContain(GLOBAL_AGENT_GUIDANCE);
    expect(readFileSync(codex, "utf8")).toContain("Keep this.");
  });

  // @lat: [[tests#Verification#Import And Setup#Agent Command Links]]
  test("agent command installation links checkout prompts and keeps a standalone copy fallback", () => {
    const source = join(projectRoot, "commands");
    const linkedHome = tempHome();
    const linked = installAgentFiles(linkedHome, source);
    expect(linked.mode).toBe("linked");
    for (const [name, fallback] of Object.entries(AGENT_COMMANDS)) {
      const path = join(linkedHome, "commands", name);
      expect(lstatSync(path).isSymbolicLink()).toBe(true);
      expect(readlinkSync(path)).toBe(join(source, name));
      expect(readFileSync(join(source, name), "utf8")).toBe(fallback);
    }
    expect(installAgentFiles(linkedHome, null).mode).toBe("linked");

    const copiedHome = tempHome();
    const copied = installAgentFiles(copiedHome, null);
    expect(copied.mode).toBe("copied");
    expect(lstatSync(join(copiedHome, "commands", "digest.md")).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(copiedHome, "commands", "digest.md"), "utf8")).toBe(AGENT_COMMANDS["digest.md"]);
  });

  // @lat: [[tests#Verification#Import And Setup#Shared Slack Retrieval Skill]]
  test("ships a shared read-only Slack skill with deterministic link parsing", () => {
    expect(parseSlackMessageUrl(
      "https://workspace.slack.com/archives/C123/p1785443302000123?thread_ts=1785443200.123456",
    )).toEqual({
      channel: "C123",
      targetTs: "1785443302.000123",
      threadTs: "1785443200.123456",
    });
    expect(parseSlackSince("7d", 2_000_000)).toBe(1_395_200);
    const skill = readFileSync(join(projectRoot, "skills", "read-slack", "SKILL.md"), "utf8");
    expect(skill).toContain("even when they do not mention smer or this skill");
    expect(skill).toContain("Stay read-only");
    const help = Bun.spawnSync([
      "bun",
      join(projectRoot, "skills", "read-slack", "scripts", "read-slack.ts"),
      "--help",
    ]);
    expect(help.exitCode).toBe(0);
    expect(help.stdout.toString()).toContain("--channel NAME_OR_ID");
  });

  // @lat: [[tests#Runtime Contract#Re-entry Context]]
  test("re-entry context lists recent sessions, requests, and unfinished git state for the cwd project only", () => {
    const home = tempHome();
    const projectPath = join(home, "work", "heron-app");
    const store = new Store(home);
    store.upsertProject({ name: "heron-app", path: projectPath, domains: [], keywords: [] });
    store.upsertProject({ name: "other-app", path: join(home, "work", "other-app"), domains: [], keywords: [] });
    const now = 1_800_000_000;
    const add = (project: string, kind: string, title: string, ageSeconds: number, meta: Record<string, unknown> = {}): number =>
      store.insertEvent({ ts: now - ageSeconds, source: "claude-code", kind: kind as "agent_session", project, title, text: title, meta })!;
    const session = add("heron-app", "agent_session", "Rebuild the heron checkout flow", 7200);
    add("heron-app", "agent_session", "Ancient session outside the window", 30 * 86400);
    const ask = add("heron-app", "x-agent-prompt", "Make the heron total update when the coupon changes", 3600);
    add("heron-app", "x-agent-prompt", "ok do it", 1800);
    add("other-app", "x-agent-prompt", "Unrelated request in another project", 600);
    const state = add("heron-app", "x-git-state", "heron-app: checkout · 3 dirty", 5 * 86400, { dirty_files: 3, ahead: 0, stash_count: 0 });

    const context = buildReentryContext(store, join(projectPath, "src"), now)!;
    expect(context.project).toBe("heron-app");
    expect(context.sessions.map((item) => item.id)).toEqual([session]);
    expect(context.asks.map((item) => item.id)).toEqual([ask]);
    expect(context.workingState?.id).toBe(state);
    const text = renderReentryContext(context, now);
    expect(text).toContain(`- #${session} 2h ago claude-code: Rebuild the heron checkout flow`);
    expect(text).toContain(`- #${state} 5d ago: heron-app: checkout · 3 dirty`);
    expect(text).not.toContain("Unrelated request");
    expect(text).not.toContain("ok do it");
    expect(Buffer.byteLength(text)).toBeLessThan(4096);

    add("heron-app", "x-git-state", "heron-app: main · clean", 60, { dirty_files: 0, ahead: 0, stash_count: 0 });
    expect(buildReentryContext(store, projectPath, now)!.workingState).toBeNull();
    store.upsertProject({ name: "quiet-app", path: join(home, "work", "quiet-app"), domains: [], keywords: [] });
    expect(buildReentryContext(store, join(home, "work", "quiet-app"), now)).toBeNull();
    expect(buildReentryContext(store, join(home, "elsewhere"), now)).toBeNull();
    store.close();
  });

  // @lat: [[tests#Import And Setup#Context Hook Install]]
  test("context hook install is idempotent, reversible, and preserves other hooks and settings", () => {
    const userHome = tempHome();
    const claude = join(userHome, ".claude", "settings.json");
    mkdirSync(dirname(claude), { recursive: true });
    const existing = { matcher: "startup", hooks: [{ type: "command", command: "bash state.sh session", timeout: 10 }] };
    writeFileSync(claude, JSON.stringify({ model: "fable", hooks: { SessionStart: [existing], Stop: [{ hooks: [{ type: "command", command: "notify" }] }] } }));
    const files = contextHookFiles(userHome);

    expect(contextHookStatus(files).map((item) => item.installed)).toEqual([false, false]);
    installContextHook(files);
    const status = installContextHook(files);
    expect(status).toMatchObject([{ agent: "claude-code", installed: true }, { agent: "codex", installed: false }]);
    expect(existsSync(join(userHome, ".codex"))).toBe(false);
    const installed = JSON.parse(readFileSync(claude, "utf8"));
    expect(installed.model).toBe("fable");
    expect(installed.hooks.Stop).toHaveLength(1);
    expect(installed.hooks.SessionStart).toHaveLength(2);
    expect(installed.hooks.SessionStart[0]).toEqual(existing);
    expect(installed.hooks.SessionStart[1].hooks[0]).toMatchObject({ type: "command", timeout: 10 });
    expect(installed.hooks.SessionStart[1].hooks[0].command.endsWith(" context --hook")).toBe(true);

    expect(removeContextHook(files)[0].installed).toBe(false);
    expect(JSON.parse(readFileSync(claude, "utf8")).hooks).toEqual({ SessionStart: [existing], Stop: [{ hooks: [{ type: "command", command: "notify" }] }] });
  });

  // @lat: [[tests#Runtime Contract#Conditional Pulse]]
  test("pulse suppresses ambient events and advances its reporting window", () => {
    const home = tempHome();
    const store = new Store(home);
    const config = { ...defaultConfig(), enabledProviders: ["shell", "git", "browser"] };
    const now = Math.floor(Date.now() / 1000);
    store.setSetting("daemon_heartbeat", String(now));
    ingestEvent(store, config, event({ ts: now - 30, source: "browser", kind: "browser_visit", title: "Docs", text: "Docs" }));
    ingestEvent(store, config, event({ ts: now - 20, source: "shell", kind: "shell_cmd", title: "bun test", text: "bun test", meta: { exit_code: 0 } }));
    ingestEvent(store, config, event({ ts: now - 10, source: "git", kind: "git_commit", project: "smer", title: "Add pulse", text: "Add pulse" }));

    const first = runPulse(store, config, { now });
    expect(first).toMatchObject({ notify: true, eventCount: 3, notableCount: 1, healthIssues: [] });
    expect(first.message).toContain("1 commit in smer");

    store.setSetting("daemon_heartbeat", String(now + 300));
    const second = runPulse(store, config, { now: now + 300 });
    expect(second).toMatchObject({ notify: false, eventCount: 0, notableCount: 0, healthIssues: [] });
    store.close();
  });

  // @lat: [[tests#Runtime Contract#Conditional Pulse Health]]
  test("pulse reports stale daemon and unhealthy providers without events", () => {
    const home = tempHome();
    const store = new Store(home);
    const config = { ...defaultConfig(), enabledProviders: ["git"] };
    const now = Math.floor(Date.now() / 1000);
    store.setSetting("daemon_heartbeat", String(now - 600));
    store.setProviderState({ id: "git", adapter: "log-tail", enabled: true, healthy: false, lastRun: now - 60, cursor: null, error: "fixture failure" });
    const result = evaluatePulse(store, config, now);
    expect(result.notify).toBe(true);
    expect(result.healthIssues).toEqual(["daemon heartbeat is 10m old", "providers unhealthy: git"]);
    expect(result.title).toBe("smer needs attention");
    store.close();
  });

  // @lat: [[tests#Runtime Contract#Health Notification State]]
  test("notifies once per health incident, reminds later, and reports recovery", () => {
    const home = tempHome();
    const store = new Store(home);
    const config = { ...defaultConfig(), enabledProviders: ["git"] };
    const now = Math.floor(Date.now() / 1000);
    store.setSetting("daemon_heartbeat", String(now));
    store.setProviderState({
      id: "git",
      adapter: "log-tail",
      enabled: true,
      healthy: false,
      lastRun: now,
      cursor: null,
      error: "fixture failure",
    });

    const first = runPulse(store, config, { now });
    expect(first).toMatchObject({ notify: true, title: "smer needs attention" });
    store.setSetting("daemon_heartbeat", String(now + 5 * 60));
    const repeated = runPulse(store, config, { now: now + 5 * 60 });
    expect(repeated).toMatchObject({ notify: false, title: "smer needs attention" });
    store.setSetting("daemon_heartbeat", String(now + 6 * 60 * 60));
    const reminder = runPulse(store, config, { now: now + 6 * 60 * 60 });
    expect(reminder).toMatchObject({ notify: true, title: "smer needs attention" });

    store.setSetting("daemon_heartbeat", String(now + 6 * 60 * 60 + 5 * 60));
    store.setProviderState({
      id: "git",
      adapter: "log-tail",
      enabled: true,
      healthy: true,
      lastRun: now + 6 * 60 * 60 + 5 * 60,
      cursor: null,
      error: null,
    });
    const recovered = runPulse(store, config, { now: now + 6 * 60 * 60 + 5 * 60 });
    expect(recovered).toMatchObject({
      notify: true,
      title: "smer recovered",
      healthIssues: [],
      message: "all capture providers and the daemon are healthy",
    });
    store.setSetting("daemon_heartbeat", String(now + 6 * 60 * 60 + 10 * 60));
    const quiet = runPulse(store, config, { now: now + 6 * 60 * 60 + 10 * 60 });
    expect(quiet.notify).toBe(false);

    const staleStore = new Store(tempHome());
    staleStore.setSetting("daemon_heartbeat", String(now - 10 * 60));
    expect(runPulse(staleStore, { ...config, enabledProviders: [] }, { now }).notify).toBe(true);
    expect(runPulse(staleStore, { ...config, enabledProviders: [] }, { now: now + 5 * 60 }).notify).toBe(false);
    staleStore.close();
    store.close();
  });

  test("CLI returns ADR-001 envelopes", () => {
    const home = tempHome();
    const cli = join(projectRoot, "src", "cli.ts");
    const emit = Bun.spawnSync(["bun", cli, "emit", "--home", home, "--source", "shell", "--kind", "shell_cmd", "--title", "compile release", "--text", "compile release", "--json"]);
    expect(emit.exitCode).toBe(0);
    expect(JSON.parse(emit.stdout.toString()).ok).toBe(true);
    const search = Bun.spawnSync(["bun", cli, "search", "--home", home, "compile", "--json"]);
    const payload = JSON.parse(search.stdout.toString());
    expect(payload).toMatchObject({ ok: true, command: "search" });
    expect(payload.result).toHaveLength(1);
    const brief = Bun.spawnSync(["bun", cli, "brief", "--home", home, "--since", "7d", "--json"]);
    expect(brief.exitCode).toBe(0);
    expect(JSON.parse(brief.stdout.toString())).toMatchObject({ ok: true, command: "brief", result: { schemaVersion: 1 } });
  });

  // @lat: [[tests#Runtime Contract#Daemon Resource Reclamation]]
  test("daemon makes a spooled event searchable within five seconds and releases scan memory", async () => {
    const home = tempHome();
    const cli = join(projectRoot, "src", "cli.ts");
    const config = { ...defaultConfig(), devRoots: [home], enabledProviders: ["shell"] };
    saveConfig(home, config);
    const seeded = new Store(home);
    seeded.setSetting("daemon_cpu_percent", "9");
    seeded.setSetting("daemon_error", "old daemon failure");
    seeded.close();
    const daemon = Bun.spawn(["bun", cli, "daemon", "--home", home, "--quiet"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      for (let attempt = 0; attempt < 100 && !(await Bun.file(join(home, "run", "daemon.pid")).exists()); attempt += 1) {
        await Bun.sleep(10);
      }
      expect(await Bun.file(join(home, "run", "daemon.pid")).exists()).toBe(true);
      const started = performance.now();
      const emit = Bun.spawnSync(["bun", cli, "emit", "--home", home, "--source", "shell", "--kind", "shell_cmd", "--title", "daemon latency", "--text", "latencyneedle", "--spool", "--json"]);
      expect(emit.exitCode).toBe(0);
      let found = false;
      while (!found && performance.now() - started < 5000) {
        const search = Bun.spawnSync(["bun", cli, "search", "--home", home, "latencyneedle", "--json"]);
        found = search.exitCode === 0 && JSON.parse(search.stdout.toString()).result.length === 1;
        if (!found) await Bun.sleep(25);
      }
      expect(found).toBe(true);
      expect(performance.now() - started).toBeLessThan(5000);
      const sampled = new Store(home);
      expect(Number(sampled.setting("daemon_rss_bytes"))).toBeLessThan(100 * 1024 * 1024);
      expect(sampled.setting("daemon_cpu_percent")).toBe("0");
      expect(sampled.setting("daemon_error")).toBe("");
      sampled.close();
    } finally {
      daemon.kill("SIGTERM");
      await daemon.exited;
    }
  }, 10_000);

  // @lat: [[tests#Runtime Contract#Bounded Daemon Generations]]
  test("restarts a daemon generation at the RSS ceiling", () => {
    expect(daemonMemoryAction(99 * 1024 * 1024)).toBe("continue");
    expect(daemonMemoryAction(100 * 1024 * 1024)).toBe("restart");
    expect(daemonMemoryAction(160 * 1024 * 1024)).toBe("restart");
  });
});
