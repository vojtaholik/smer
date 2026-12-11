import { chmodSync, constants, copyFileSync, createReadStream, createWriteStream, renameSync, rmSync, statSync, utimesSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join, relative, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { createZstdCompress } from "node:zlib";
import { ensurePrivateDir } from "../config.ts";
import { isCursorTranscript, recursiveFiles, type ProviderRunResult } from "./local.ts";

/** Source bytes one daemon run may archive; an explicit backfill has no limit. */
export const ARCHIVE_RUN_BUDGET_BYTES = 256 * 1024 * 1024;
const QUIET_MS = 10 * 60_000;

export interface ArchiveSource {
  provider: string;
  root: string;
  matches: (path: string) => boolean;
}

export interface ArchiveStatus {
  files: number;
  bytes: number;
  pending: number;
}

export function archiveSources(userHome = homedir()): ArchiveSource[] {
  return [
    { provider: "claude-code", root: join(userHome, ".claude", "projects"), matches: isClaudeSessionFile },
    { provider: "codex", root: join(userHome, ".codex", "sessions"), matches: isCodexRollout },
    { provider: "codex", root: join(userHome, ".codex", "archived_sessions"), matches: isCodexRollout },
    { provider: "cursor", root: join(userHome, ".cursor", "projects"), matches: isCursorTranscript },
  ];
}

function isClaudeSessionFile(path: string): boolean {
  return extname(path) === ".jsonl" || path.includes(`${sep}tool-results${sep}`);
}

function isCodexRollout(path: string): boolean {
  return basename(path).startsWith("rollout-") && /\.jsonl(?:\.zst)?$/.test(path);
}

/** Directory that mirrors one source root inside the archive. */
export function archiveRoot(home: string, source: ArchiveSource): string {
  return join(home, "archive", source.provider, basename(source.root));
}

function archivePath(home: string, source: ArchiveSource, path: string): string {
  const target = join(archiveRoot(home, source), relative(source.root, path));
  return path.endsWith(".zst") ? target : `${target}.zst`;
}

/** Resolves a captured source-log path to its archived copy, whether or not that copy exists yet. */
export function archivePathForSource(home: string, path: string, sources = archiveSources()): string | null {
  const source = sources.find((item) => path.startsWith(`${item.root}${sep}`));
  return source ? archivePath(home, source, path) : null;
}

function isCurrent(target: string, sourceMtimeMs: number): boolean {
  try {
    return Math.abs(statSync(target).mtimeMs - sourceMtimeMs) < 2;
  } catch {
    return false;
  }
}

function quietSourceFiles(sources: ArchiveSource[], now: number): Array<{ source: ArchiveSource; path: string; size: number; atime: Date; mtime: Date; mtimeMs: number }> {
  const files = [];
  for (const source of sources) {
    for (const path of recursiveFiles(source.root, 8)) {
      if (!source.matches(path)) continue;
      try {
        const stats = statSync(path);
        if (now - stats.mtimeMs < QUIET_MS) continue;
        files.push({ source, path, size: stats.size, atime: stats.atime, mtime: stats.mtime, mtimeMs: stats.mtimeMs });
      } catch {
        // Source logs can rotate while the sweep is running.
      }
    }
  }
  return files;
}

/**
 * Copies quiet agent logs into `~/.smer/archive` as zstd so history survives source-tool retention.
 * The copy carries the source mtime, which is the only state: a matching mtime means current.
 */
export async function archiveAgentLogs(
  home: string,
  options: { maxBytes?: number; sources?: ArchiveSource[] } = {},
): Promise<ProviderRunResult> {
  const result: ProviderRunResult = { provider: "archive", scanned: 0, inserted: 0, duplicates: 0, warnings: [] };
  let budget = options.maxBytes ?? Infinity;
  let deferred = 0;
  for (const file of quietSourceFiles(options.sources ?? archiveSources(), Date.now())) {
    result.scanned += 1;
    const target = archivePath(home, file.source, file.path);
    if (isCurrent(target, file.mtimeMs)) {
      result.duplicates += 1;
      continue;
    }
    if (budget <= 0) {
      deferred += 1;
      continue;
    }
    budget -= file.size;
    const partial = `${target}.partial`;
    try {
      ensurePrivateDir(dirname(target));
      if (file.path.endsWith(".zst")) copyFileSync(file.path, partial, constants.COPYFILE_FICLONE);
      else await pipeline(createReadStream(file.path), createZstdCompress(), createWriteStream(partial, { mode: 0o600 }));
      chmodSync(partial, 0o600);
      utimesSync(partial, file.atime, file.mtime);
      renameSync(partial, target);
      result.inserted += 1;
    } catch (error) {
      rmSync(partial, { force: true });
      if (result.warnings.length < 20) result.warnings.push(`${file.path}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (deferred) result.warnings.push(`${deferred} file(s) deferred to the next run by the ${Math.round((options.maxBytes ?? 0) / 1024 / 1024)} MB budget`);
  return result;
}

export function archiveStatus(home: string, sources = archiveSources()): ArchiveStatus {
  const status: ArchiveStatus = { files: 0, bytes: 0, pending: 0 };
  for (const path of recursiveFiles(join(home, "archive"), 12)) {
    if (path.endsWith(".partial")) continue;
    try {
      status.bytes += statSync(path).size;
      status.files += 1;
    } catch {
      // A concurrent sweep may be replacing this copy.
    }
  }
  for (const file of quietSourceFiles(sources, Date.now())) {
    if (!isCurrent(archivePath(home, file.source, file.path), file.mtimeMs)) status.pending += 1;
  }
  return status;
}
