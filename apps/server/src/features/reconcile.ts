// Feature (persistent entity ID) reconciliation on the server
// (apps/server/README.md#feature-reconciliation): every GTFS feed version in gtfs_feeds that
// hasn't been reconciled, oldest first (gtfs_feeds.seq), one transaction per version.
// Catching up from an empty registry is the same loop. A version's zip comes from
// var/raw/gtfs/<feed>/<version>/, or the archive when it isn't there.

import { existsSync } from "node:fs";
import { sql } from "kysely";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  feedPaths,
  readOsmBusStops,
  VAR_DIR,
} from "@transitopia/data/paths.ts";
import type {
  OsmBusStop,
  OsmStopSettings,
} from "@transitopia/transit-core/features/osm-stops.ts";
import { readFeedRecords } from "@transitopia/data/gtfs-features.ts";
import type { Db } from "@transitopia/db/connect.ts";
import type { FeedInfo } from "@transitopia/transit-core/config.ts";
import {
  reconcile,
  type FeedRecords,
  type ReconcileSettings,
} from "@transitopia/transit-core/features/reconcile.ts";
import { run } from "@transitopia/data/exec.ts";
import {
  applyDecisions,
  idMinter,
  linkOsmStops,
  loadSnapshot,
  lockRegistry,
  mergeSharedExchanges,
  mergeSharedStops,
  type ApplyResult,
} from "./registry.ts";

export interface ReconciledVersion extends ApplyResult {
  feed: string;
  version: string;
  seq: number;
}

export async function reconcileFeeds(opts: {
  db: Db;
  /** Each feed's settings reconciliation reads (`reconcileVersion`). */
  feeds: Pick<
    FeedInfo,
    "id" | "operator" | "routeKey" | "stationNames" | "sameNameStopsM"
  >[];
  settings: ReconcileSettings;
  /** Matching stops to OSM's bus stops, for their osm-node refs. */
  osmStops: OsmStopSettings;
  /** Where archived zips are (ARCHIVE_REMOTE), for versions no longer on disk. */
  archiveRemote?: string | undefined;
  /**
   * Go on past a version whose zip can't be found (local registries only: its refs' ranges then
   * break there). Otherwise the feed's later versions wait for it.
   */
  skipMissing?: boolean | undefined;
  log?: (msg: string) => void;
}): Promise<ReconciledVersion[]> {
  const { db, settings } = opts;
  const log = opts.log ?? (() => {});
  const out: ReconciledVersion[] = [];
  for (const feed of opts.feeds) {
    const done = await db
      .selectFrom("gtfs_feeds")
      .select((eb) => eb.fn.max("seq").as("seq"))
      .where("feed_id", "=", feed.id)
      .where("reconciled_at", "is not", null)
      .executeTakeFirst();
    let prevSeq = done?.seq ?? undefined;
    // Versions recorded below the newest reconciled one (a zip skipped with --skip-missing, or added
    // out of order) can't be reconciled: refs' ranges only grow at their newest end. Say so.
    const behind = await db
      .selectFrom("gtfs_feeds")
      .select(["version", "seq"])
      .where("feed_id", "=", feed.id)
      .where("reconciled_at", "is", null)
      .where("seq", "<", prevSeq ?? 0)
      .execute();
    for (const v of behind)
      log(
        `features: ${feed.id} ${v.version} (seq ${v.seq}) is older than the newest reconciled version and won't be reconciled`,
      );
    const pending = await db
      .selectFrom("gtfs_feeds")
      .select(["version", "seq", "object_key"])
      .where("feed_id", "=", feed.id)
      .where("reconciled_at", "is", null)
      .where("seq", ">", prevSeq ?? 0)
      .orderBy("seq")
      .execute();
    for (const v of pending) {
      const zip = await zipOf(
        feed.id,
        v.version,
        v.object_key,
        opts.archiveRemote,
      );
      if (!zip) {
        if (opts.skipMissing) {
          log(
            `features: ${feed.id} ${v.version}: no zip on disk or in the archive, skipped`,
          );
          continue;
        }
        log(
          `features: ${feed.id} ${v.version}: no zip on disk or in the archive; its later versions wait for it`,
        );
        break;
      }
      try {
        const t0 = Date.now();
        const records = await readFeedRecords(zip.path);
        const result = await reconcileVersion(db, {
          feed,
          version: v.version,
          seq: v.seq,
          prevSeq,
          records,
          settings,
        });
        prevSeq = v.seq;
        out.push({ feed: feed.id, version: v.version, seq: v.seq, ...result });
        log(
          `features: ${feed.id} ${v.version}: ${result.minted} minted, ${result.merged ? `${result.merged} twins merged, ` : ""}${result.updated} updated, ${result.refsExtended} refs carried on, ${result.refsAdded} added, ${result.reactivated} reactivated, ${result.flagged} flagged (${Date.now() - t0} ms)`,
        );
      } finally {
        await zip.cleanup();
      }
    }
  }
  // The first reconciliation adds tens of thousands of refs at once: refresh the planner's
  // statistics, or the statistics views join as if the tables were empty.
  if (out.some((r) => r.minted || r.refsAdded))
    await sql`analyze features, feature_refs`.execute(db);
  // Stops and exchanges several feeds serve that were minted apart (docs/DESIGN.md#shared-stops):
  // new versions match them as they come, but one minted before its twin in another feed was, or
  // before the rule existed, is only found here.
  // Exchanges first, so stops at an exchange minted twice end up in one, not flagged apart.
  const { exchanges, merges } = await db.transaction().execute(async (tx) => {
    await lockRegistry(tx);
    return {
      exchanges: await mergeSharedExchanges(tx, settings),
      merges: await mergeSharedStops(tx, settings),
    };
  });
  for (const m of exchanges)
    log(
      `features: merged exchange ${m.from} into ${m.into}, the same exchange in another feed (${m.m} m)`,
    );
  for (const m of merges)
    log(
      `features: merged ${m.from} into ${m.into}, the same stop in another feed (${m.match === "code" ? "same stop code" : "nearby"}, ${m.m} m)`,
    );
  // Each stop's OSM node (docs/DESIGN.md#osm-bus-stops), from the bus stops fetched with the feed's
  // roads; after the merges, so twins in two feeds have become one feature that can have it.
  const osm = new Map<string, OsmBusStop[]>();
  for (const f of opts.feeds) {
    const stops = await readOsmBusStops(f.id);
    if (stops) osm.set(f.id, stops);
  }
  if (osm.size) {
    const r = await db.transaction().execute(async (tx) => {
      await lockRegistry(tx);
      return linkOsmStops(tx, osm, opts.osmStops);
    });
    log(
      `features: OSM bus stops of ${osm.size} feeds: ${r.added} osm-node refs added, ${r.removed} removed, ${r.ambiguous} nodes matching several stops left out`,
    );
  }
  return out;
}

/** Reconcile one feed version and mark it reconciled, in one transaction. */
export async function reconcileVersion(
  db: Db,
  v: {
    feed: Pick<
      FeedInfo,
      "id" | "operator" | "routeKey" | "stationNames" | "sameNameStopsM"
    >;
    version: string;
    seq: number;
    prevSeq: number | undefined;
    records: FeedRecords;
    settings: ReconcileSettings;
  },
): Promise<ApplyResult> {
  return db.transaction().execute(async (tx) => {
    await lockRegistry(tx);
    const decisions = reconcile({
      feed: v.feed.id,
      operator: v.feed.operator,
      routeKey: v.feed.routeKey,
      stationNames: v.feed.stationNames,
      sameNameStopsM: v.feed.sameNameStopsM,
      seq: v.seq,
      prevSeq: v.prevSeq,
      records: v.records,
      snapshot: await loadSnapshot(tx, v.feed.id),
      settings: v.settings,
      mint: await idMinter(tx),
    });
    const r = await applyDecisions(tx, v.feed.id, decisions);
    await tx
      .updateTable("gtfs_feeds")
      .set({ reconciled_at: new Date() })
      .where("feed_id", "=", v.feed.id)
      .where("version", "=", v.version)
      .execute();
    return r;
  });
}

/** A version's zip: on disk, or fetched from the archive into a temporary directory. */
async function zipOf(
  feed: string,
  version: string,
  objectKey: string | null,
  archiveRemote: string | undefined,
): Promise<{ path: string; cleanup: () => Promise<void> } | undefined> {
  const local = join(feedPaths(feed).raw, version, "google_transit.zip");
  if (existsSync(local)) return { path: local, cleanup: async () => {} };
  if (!objectKey || !archiveRemote) return undefined;
  const dir = await mkdtemp(join(VAR_DIR, "tmp-gtfs-"));
  const path = join(dir, "google_transit.zip");
  try {
    await run("rclone", ["copyto", `${archiveRemote}/${objectKey}`, path]);
  } catch {
    await rm(dir, { recursive: true, force: true });
    return undefined;
  }
  return { path, cleanup: () => rm(dir, { recursive: true, force: true }) };
}
