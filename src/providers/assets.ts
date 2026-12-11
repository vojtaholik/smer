import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import type { SmerConfig } from "../types.ts";
import type { Store } from "../store.ts";
import { boundedStrings } from "../bounds.ts";
import { contentHash, ingestEvent, resolveProjectEvidence } from "../events.ts";
import type { ProviderRunResult } from "./local.ts";

const ASSET_EXTENSIONS = new Set([".avif", ".gif", ".heic", ".jpeg", ".jpg", ".png", ".svg", ".webp"]);

/** Saves are grouped per project and clock hour; one icon pack or render run becomes one event, not thousands. */
const BURST_SECONDS = 3600;
const MAX_LISTED_FILES = 50;

export interface SavedAsset {
  path: string;
  bytes: number;
  savedAt: number;
}

interface AssetBurst {
  project: string | null;
  hour: number;
  files: SavedAsset[];
}

// @lat: [[architecture#System Architecture#Provider System]]
export function scanAssets(
  store: Store,
  config: SmerConfig,
  since?: number,
  candidatePaths?: string[],
): ProviderRunResult {
  const result: ProviderRunResult = { provider: "assets", scanned: 0, inserted: 0, duplicates: 0, warnings: [] };
  const now = Math.floor(Date.now() / 1000);
  const previous = Number(store.providerState("assets")?.cursor || 0);
  // Every scan starts at an hour boundary, so each burst it touches is recomputed whole from the filesystem.
  const requested = since ?? (previous ? Math.max(0, previous - 60) : now - 86400);
  const windowStart = requested - (requested % BURST_SECONDS);
  const paths = candidatePaths || discoverRecentAssets(assetRoots(config), windowStart, config.excludedRoots, result.warnings);

  const saved: SavedAsset[] = [];
  for (const rawPath of new Set(paths)) {
    const path = resolve(rawPath);
    if (!ASSET_EXTENSIONS.has(extname(path).toLowerCase()) || isExcluded(path, config.excludedRoots)) continue;
    let stat: ReturnType<typeof statSync>;
    try {
      stat = statSync(path);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    const savedAt = Math.floor(stat.mtimeMs / 1000);
    if (savedAt < windowStart || savedAt > now + 300) continue;

    result.scanned += 1;
    saved.push({ path, bytes: stat.size, savedAt });
  }
  recordAssetBursts(store, config, saved, result);
  result.cursor = String(now);
  return result;
}

/** Groups saves by project and clock hour and upserts one event per group; a recorded burst never loses saves. */
export function recordAssetBursts(store: Store, config: SmerConfig, saved: SavedAsset[], result: ProviderRunResult): void {
  const projects = store.projects();
  const projectByDirectory = new Map<string, string | null>();
  const bursts = new Map<string, AssetBurst>();
  for (const file of saved) {
    const directory = dirname(file.path);
    if (!projectByDirectory.has(directory)) projectByDirectory.set(directory, resolveProjectEvidence({ cwd: directory }, projects));
    const project = projectByDirectory.get(directory) ?? null;
    const hour = Math.floor(file.savedAt / BURST_SECONDS);
    const key = `${project ?? `directory:${directory}`}:${hour}`;
    const burst = bursts.get(key) ?? { project, hour, files: [] };
    burst.files.push(file);
    bursts.set(key, burst);
  }

  for (const [key, burst] of bursts) {
    const hash = contentHash("asset-burst", key);
    const files = burst.files.sort((left, right) => right.savedAt - left.savedAt || left.path.localeCompare(right.path));
    const bytes = files.reduce((total, file) => total + file.bytes, 0);
    const existing = store.db.query("SELECT meta FROM events WHERE content_hash = ?").get(hash) as { meta: string } | null;
    if (existing) {
      const meta = JSON.parse(existing.meta) as Record<string, unknown>;
      // Files deleted or saved again since the burst was recorded would shrink a recount; keep the fuller record.
      const unchanged = meta.count === files.length && meta.bytes === bytes && meta.last_saved_at === files[0].savedAt;
      if (unchanged || Number(meta.count) > files.length) {
        result.duplicates += 1;
        continue;
      }
    }
    const root = commonDirectory(files.map((file) => dirname(file.path)));
    const listed = boundedStrings(files.map((file) => relative(root, file.path)), { maxItems: MAX_LISTED_FILES, maxBytes: 16 * 1024, maxItemBytes: 512 });
    const extensions: Record<string, number> = {};
    for (const file of files) {
      const extension = extname(file.path).toLowerCase();
      extensions[extension] = (extensions[extension] || 0) + 1;
    }
    const names = listed.values.map((name) => name.replaceAll("@", " at "));
    const ingested = ingestEvent(
      store,
      config,
      {
        ts: files[0].savedAt,
        source: "assets",
        kind: "x-asset-save",
        project: burst.project,
        title: (files.length === 1 ? `Saved asset: ${names[0]}` : `Saved ${files.length} assets in ${burst.project ?? basename(root)}`).slice(0, 240),
        text: [...names, files.length > names.length ? `and ${files.length - names.length} more` : "", "Local assets saved", root].filter(Boolean).join("\n"),
        meta: {
          cwd: root,
          count: files.length,
          bytes,
          directories: new Set(files.map((file) => dirname(file.path))).size,
          extensions,
          files: listed.values,
          first_saved_at: files.at(-1)!.savedAt,
          last_saved_at: files[0].savedAt,
          truncated: files.length > listed.values.length,
          content_captured: false,
          activity_basis: "filesystem-mtime",
        },
      },
      { contentHash: hash, upsert: true },
    );
    if (ingested.duplicate) result.duplicates += 1;
    else result.inserted += 1;
  }
}

function commonDirectory(directories: string[]): string {
  let shared = directories[0].split("/");
  for (const directory of directories) {
    const segments = directory.split("/");
    let length = 0;
    while (length < shared.length && length < segments.length && shared[length] === segments[length]) length += 1;
    shared = shared.slice(0, length);
  }
  return shared.join("/") || "/";
}

function assetRoots(config: SmerConfig): string[] {
  return [...new Set(config.devRoots)].filter(existsSync);
}

function discoverRecentAssets(roots: string[], since: number, excluded: string[], warnings: string[]): string[] {
  if (process.platform === "darwin") {
    const iso = new Date(since * 1000).toISOString();
    const query = `kMDItemFSContentChangeDate >= $time.iso(${iso}) && kMDItemContentTypeTree == "public.image"c`;
    const paths: string[] = [];
    for (const root of roots) {
      const scan = Bun.spawnSync(["mdfind", "-onlyin", root, query], { stdout: "pipe", stderr: "pipe" });
      if (scan.exitCode !== 0) {
        warnings.push(`Spotlight asset scan failed for ${root}: ${scan.stderr.toString().trim()}`);
        continue;
      }
      paths.push(...scan.stdout.toString().split("\n").filter(Boolean));
    }
    return paths.filter((path) => !isExcluded(path, excluded));
  }
  return roots.flatMap((root) => walkRecentAssets(root, since, excluded));
}

function walkRecentAssets(root: string, since: number, excluded: string[]): string[] {
  const output: string[] = [];
  const queue = [root];
  while (queue.length) {
    const directory = queue.pop()!;
    let entries: ReturnType<typeof readdirSync>;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!isExcluded(path, excluded)) queue.push(path);
      } else if (entry.isFile() && ASSET_EXTENSIONS.has(extname(entry.name).toLowerCase())) {
        try {
          if (statSync(path).mtimeMs / 1000 >= since) output.push(path);
        } catch {
          // The file may disappear while scanning.
        }
      }
    }
  }
  return output;
}

function isExcluded(path: string, excluded: string[]): boolean {
  const segments = path.split("/");
  return excluded.some((name) => segments.includes(name));
}
