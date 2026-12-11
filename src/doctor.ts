import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import type { SmerConfig } from "./types.ts";
import type { Store } from "./store.ts";
import { codexPermissionWarnings } from "./providers/local.ts";
import { listProviders } from "./providers/index.ts";
import { archiveStatus } from "./providers/archive.ts";

export interface DoctorCheck {
  id: string;
  status: "ok" | "warn" | "fail";
  message: string;
  details?: unknown;
}

const STALE_AFTER_DAYS = 14;

export interface StorageUsage {
  bytes: number;
  files: number;
  largest: { path: string; bytes: number } | null;
}

export function doctor(store: Store, config: SmerConfig): { healthy: boolean; checks: DoctorCheck[] } {
  const checks: DoctorCheck[] = [];
  const mode = statSync(store.home).mode & 0o777;
  checks.push({
    id: "home-permissions",
    status: mode === 0o700 ? "ok" : "fail",
    message: mode === 0o700 ? `${store.home} is private (700)` : `${store.home} permissions are ${mode.toString(8)}; expected 700`,
  });

  const integrity = store.db.query("PRAGMA integrity_check").get() as { integrity_check: string };
  checks.push({
    id: "database-integrity",
    status: integrity.integrity_check === "ok" ? "ok" : "fail",
    message: `SQLite integrity: ${integrity.integrity_check}`,
  });
  const modeRow = store.db.query("PRAGMA journal_mode").get() as { journal_mode: string };
  checks.push({
    id: "wal",
    status: modeRow.journal_mode.toLowerCase() === "wal" ? "ok" : "fail",
    message: `Journal mode: ${modeRow.journal_mode}`,
  });

  const events = store.db.query("SELECT count(*) AS count FROM events").get() as { count: number };
  const fts = store.db.query("SELECT count(*) AS count FROM events_fts").get() as { count: number };
  checks.push({
    id: "fts",
    status: Number(events.count) === Number(fts.count) ? "ok" : "fail",
    message: `FTS index has ${fts.count} of ${events.count} events`,
  });

  const spool = readdirSync(join(store.home, "spool")).filter((file) => file.endsWith(".jsonl"));
  checks.push({
    id: "spool",
    status: spool.length > 100 ? "warn" : "ok",
    message: `${spool.length} spool file${spool.length === 1 ? "" : "s"} pending`,
  });
  const rejectedDir = join(store.home, "spool", "rejected");
  const rejectedFiles = existsSync(rejectedDir)
    ? readdirSync(rejectedDir).filter((file) => file.endsWith(".jsonl"))
    : [];
  checks.push({
    id: "rejected-events",
    status: rejectedFiles.length ? "warn" : "ok",
    message: rejectedFiles.length
      ? `${rejectedFiles.length} rejected spool file(s) need review in ${rejectedDir}`
      : "No rejected spool events",
  });

  const shellPath = join(store.home, "shell.zsh");
  const zshrc = join(homedir(), ".zshrc");
  const shellInstalled = existsSync(shellPath) && existsSync(zshrc) && readFileSync(zshrc, "utf8").includes(shellPath);
  checks.push({
    id: "shell-hook",
    status: shellInstalled ? "ok" : "warn",
    message: shellInstalled ? "zsh hook is installed" : "zsh hook is not installed; run smer setup --install-shell",
  });

  const heartbeat = Number(store.setting("daemon_heartbeat") || 0);
  const age = Math.floor(Date.now() / 1000) - heartbeat;
  checks.push({
    id: "daemon",
    status: heartbeat && age < 180 ? "ok" : "warn",
    message: heartbeat ? `Last daemon heartbeat ${age}s ago` : "No daemon heartbeat recorded",
  });

  const rss = Number(store.setting("daemon_rss_bytes") || 0);
  checks.push({
    id: "memory-budget",
    status: !rss || rss < 100 * 1024 * 1024 ? "ok" : "fail",
    message: rss ? `Daemon RSS ${(rss / 1024 / 1024).toFixed(1)} MB (budget <100 MB)` : "Daemon memory has not been sampled yet",
  });

  const cpu = Number(store.setting("daemon_cpu_percent") || 0);
  checks.push({
    id: "cpu-budget",
    status: !cpu || cpu < 0.3 ? "ok" : "fail",
    message: cpu ? `Daemon CPU ${cpu.toFixed(3)}% (budget <0.3%)` : "Daemon CPU has not completed a 30s sample yet",
  });

  const dailyBytes = store.db
    .query("SELECT COALESCE(sum(length(title)+length(text)+length(meta)+128), 0) AS bytes FROM events WHERE ts >= ?")
    .get(Math.floor(Date.now() / 1000) - 86400) as { bytes: number };
  checks.push({
    id: "write-budget",
    status: Number(dailyBytes.bytes) < 20 * 1024 * 1024 ? "ok" : "fail",
    message: `Approximate event data written in 24h: ${(Number(dailyBytes.bytes) / 1024 / 1024).toFixed(2)} MB (budget <20 MB)`,
  });

  const sourceRoots = [
    join(homedir(), ".claude", "projects"),
    join(homedir(), ".codex", "sessions"),
    join(homedir(), ".codex", "archived_sessions"),
    join(homedir(), ".cursor", "projects"),
  ];
  const sourceLogs = sourceLogStorage(sourceRoots);
  checks.push({
    id: "source-log-storage",
    status: sourceLogs.bytes >= 10 * 1024 ** 3 ? "warn" : "ok",
    message: `${formatBytes(sourceLogs.bytes)} across ${sourceLogs.files} external agent log files; smer reads bounded slices and never deletes source history`,
    details: sourceLogs.largest
      ? { largest: sourceLogs.largest.path, largestBytes: sourceLogs.largest.bytes }
      : undefined,
  });

  const providerChecks = listProviders(store, config).filter((provider) => provider.enabled);
  const archive = archiveStatus(store.home);
  const archiveEnabled = providerChecks.some((provider) => provider.id === "archive");
  checks.push({
    id: "session-archive",
    status: archiveEnabled ? "ok" : "warn",
    message: archiveEnabled
      ? `${archive.files} agent log file(s) archived in ${formatBytes(archive.bytes)}; ${archive.pending} pending`
      : `Archive provider is disabled; ${archive.pending} agent log file(s) exist only in their source tool. Run smer providers enable archive`,
  });
  const unhealthy = providerChecks.filter((provider) => !provider.healthy);
  const neverRun = providerChecks.filter((provider) => !provider.lastRun && !["shell", "chatgpt"].includes(provider.id));
  checks.push({
    id: "providers",
    status: unhealthy.length ? "fail" : neverRun.length ? "warn" : "ok",
    message: unhealthy.length
      ? `${unhealthy.length} enabled provider(s) unhealthy`
      : neverRun.length
        ? `${neverRun.length} enabled provider(s) have not completed a run yet`
        : `${providerChecks.length} enabled provider(s) healthy`,
    details: [
      ...unhealthy.map((provider) => ({ id: provider.id, error: provider.error })),
      ...neverRun.map((provider) => ({ id: provider.id, status: "never-run" })),
    ],
  });

  const staleBefore = Math.floor(Date.now() / 1000) - STALE_AFTER_DAYS * 86400;
  const sources = store.db
    .query("SELECT source, count(*) AS count, max(ts) AS last FROM events GROUP BY source")
    .all() as Array<{ source: string; count: number; last: number }>;
  const enabledIds = new Set(providerChecks.map((provider) => provider.id));
  const stale = sources.filter((row) => enabledIds.has(row.source) && row.count >= 20 && row.last < staleBefore);
  checks.push({
    id: "capture-staleness",
    status: stale.length ? "warn" : "ok",
    message: stale.length
      ? `${stale.length} enabled provider(s) captured nothing in ${STALE_AFTER_DAYS} days: ${stale.map((row) => `${row.source} (last ${new Date(row.last * 1000).toISOString().slice(0, 10)})`).join(", ")}`
      : `Every provider with history captured an event in the last ${STALE_AFTER_DAYS} days`,
    details: stale.map((row) => ({ id: row.source, lastEvent: row.last, events: row.count })),
  });

  const permissions = codexPermissionWarnings();
  checks.push({
    id: "codex-permissions",
    status: permissions.length ? "warn" : "ok",
    message: permissions.length ? `${permissions.length} Codex session permission warning(s)` : "Codex session permissions look private",
    details: permissions,
  });

  const configSecrets = findLikelySecrets(join(store.home, "config.toml"));
  checks.push({
    id: "config-secrets",
    status: configSecrets.length ? "fail" : "ok",
    message: configSecrets.length ? "Possible secret values found in config.toml" : "No obvious secret values found in config.toml",
    details: configSecrets,
  });

  return { healthy: !checks.some((check) => check.status === "fail"), checks };
}

export function sourceLogStorage(roots: string[]): StorageUsage {
  const usage: StorageUsage = { bytes: 0, files: 0, largest: null };
  const pending = [...roots];
  while (pending.length) {
    const path = pending.pop()!;
    let entries;
    try {
      entries = readdirSync(path, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) {
        pending.push(child);
        continue;
      }
      if (!entry.isFile() || !/\.(?:jsonl|txt)$/i.test(entry.name)) continue;
      try {
        const bytes = statSync(child).size;
        usage.bytes += bytes;
        usage.files += 1;
        if (!usage.largest || bytes > usage.largest.bytes) usage.largest = { path: child, bytes };
      } catch {
        // Source logs can rotate while diagnostics are running.
      }
    }
  }
  return usage;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

function findLikelySecrets(path: string): string[] {
  if (!existsSync(path)) return [];
  const findings: string[] = [];
  const lines = readFileSync(path, "utf8").split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^\s*(?:token|api_key|secret|password)\s*=\s*"(?!(?:smer|smem)-)[^"]{8,}"/i.test(line)) findings.push(`line ${index + 1}`);
  }
  return findings;
}
