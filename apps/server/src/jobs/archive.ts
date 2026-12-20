// Copies closed recordings to object storage (for developer snapshots and replay; deployment/README.md#snapshots-for-development) and expires raw data: its rows in the database after
// databaseRetentionDays, its hour files (locally and in the archive) after retentionDays. Service
// changes, alerts and dispatch versions are kept.

import { existsSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  AIS_HISTORY_DIR,
  DISPATCH_HISTORY_DIR,
  RT_HISTORY_DIR,
} from "@transitopia/data/paths.ts";
import type { Db } from "@transitopia/db/connect.ts";
import { dropExpiredPartitions } from "@transitopia/db/partitions.ts";
import type { FeedInfo } from "@transitopia/transit-core/config.ts";
import { toWallTime } from "@transitopia/transit-core/time.ts";
import { run } from "@transitopia/data/exec.ts";

/**
 * Upload closed hour files (and the kept records) to `remote`. The open hour is left for later.
 * Recordings are per feed (rt-history/<feed>/…): rclone patterns without a leading "/" match at any
 * depth, so these cover every feed's.
 */
export async function archiveRecordings(remote: string): Promise<void> {
  const copy = async (dir: string, dest: string, filters: string[]) => {
    // Nothing recorded there (yet), e.g. no AIS key.
    if (!existsSync(dir)) return;
    await run("rclone", [
      "copy",
      dir,
      `${remote}/${dest}`,
      ...filters,
      "--s3-no-check-bucket",
    ]);
  };
  const include = (...globs: string[]) =>
    globs.flatMap((g) => ["--include", g]);
  await copy(
    RT_HISTORY_DIR,
    "rt-history",
    include("*.ndjson.gz", "changes/*.json", "coverage.json"),
  );
  await copy(
    AIS_HISTORY_DIR,
    "ais-history",
    include("*.ndjson.gz", "coverage.json"),
  );
  await copy(DISPATCH_HISTORY_DIR, "dispatch-history", []);
}

const localDay = (t: number, tz: string) => {
  const w = toWallTime(t, tz);
  return `${w.year}-${String(w.month).padStart(2, "0")}-${String(w.day).padStart(2, "0")}`;
};

/**
 * Delete raw rows older than `databaseRetentionDays` and hour files older than `retentionDays`.
 * Returns what was removed, for the job log.
 */
export async function expireRawData(opts: {
  db: Db | undefined;
  /** Hour files, locally and in the archive. */
  retentionDays: number;
  /** Rows in the database (positions, AIS fixes, the request ledger). */
  databaseRetentionDays: number;
  archiveRemote: string | undefined;
  /** The feeds, whose recordings are named by local date in each one's zone. */
  feeds: readonly Pick<FeedInfo, "id" | "timezone">[];
  now?: number;
}): Promise<{ partitions: string[]; dirs: string[] }> {
  const now = opts.now ?? Date.now();
  const cutoff = now - opts.retentionDays * 86_400_000;
  const dbCutoff = now - opts.databaseRetentionDays * 86_400_000;
  const partitions =
    opts.db ? await dropExpiredPartitions(opts.db, dbCutoff) : [];
  if (opts.db)
    await opts.db
      .deleteFrom("upstream_requests")
      .where("ts", "<", new Date(dbCutoff))
      .execute();
  const dirs: string[] = [];
  const zones = new Map(opts.feeds.map((f) => [f.id, f.timezone]));
  // Each feed's recordings (var/rt-history/<feed>/<date>/, var/ais-history/<feed>/<date>/), with
  // the first local date to keep in its zone (UTC for a feed no longer served).
  const feedDirs: { base: string; oldest: string }[] = [];
  for (const root of [RT_HISTORY_DIR, AIS_HISTORY_DIR])
    for (const d of await readdir(root, { withFileTypes: true }).catch(
      () => [],
    ))
      if (d.isDirectory())
        feedDirs.push({
          base: join(root, d.name),
          oldest: localDay(cutoff, zones.get(d.name) ?? "UTC"),
        });
  for (const { base, oldest } of feedDirs) {
    let days: string[] = [];
    try {
      days = await readdir(base);
    } catch {
      continue;
    }
    for (const d of days)
      if (/^\d{4}-\d{2}-\d{2}$/.test(d) && d < oldest) {
        await rm(join(base, d), { recursive: true, force: true });
        dirs.push(join(base, d));
      }
  }
  // Each feed's hour files in the bucket: rt-history/<feed>/<date>/, ais-history/<feed>/<date>/.
  if (opts.archiveRemote)
    for (const sub of ["rt-history", "ais-history"])
      await run(
        "rclone",
        [
          "delete",
          `${opts.archiveRemote}/${sub}`,
          "--min-age",
          `${opts.retentionDays}d`,
          "--include",
          "/*/????-??-??/*.ndjson.gz",
        ],
        // 3: directory not found, i.e. nothing archived there yet.
        { okCodes: [0, 3] },
      );
  return { partitions, dirs };
}
