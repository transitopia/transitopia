// Import recorded history into the database (apps/server/README.md#command-line-tools)
// Idempotent: hours, batches and versions already imported (with their positions or fixes) are
// skipped, so it fills in a restored developer snapshot (npm run snapshot:pull -- --db).
//
//   npm run db:import-history [-- --var <dir>] [--from YYYY-MM-DD] [--to YYYY-MM-DD]
//
// It imports into DATABASE_URL's database, else the local one (npm run db:up). --from and --to
// (inclusive, the recordings' local dates) limit which hour files are imported: e.g. on the server,
// to recompute statistics for dates whose rows have expired (recording.json →
// databaseRetentionDays) with npm run stats. The retention job drops them again the next day.
//
// For each feed with real time (config/feeds/<feed>/feed.json):
//   var/rt-history/<feed>/<date>/<HH>.ndjson[.gz]  → rt_polls + rt_positions
//   var/rt-history/<feed>/changes/<date>.json      → trip_changes (drawn routes only, as recorded)
//   var/raw/gtfs/<feed>/<version>/                 → gtfs_feeds (without archive keys; the data job uploads them)
// and:
//   var/ais-history/<feed>/<date>/<HH>.ndjson[.gz] → rt_polls + ais_fixes, for each feed with vessels
//   var/dispatch-history/<network>/<date>/<v>.json    → dispatch_versions
//   config/feeds/<feed>/observations → corrections (as on every start)
//
// The files themselves stay where they are: the server keeps serving /rt/history, service changes and
// dispatch versions from them. Alerts (the ones inside changes/) aren't
// imported into the alerts table: they're in another shape (our route keys, not GTFS ids).

import { readdir, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import {
  railNetworks,
  VAR_DIR,
  PUBLIC_DIR,
  readFeeds,
  readJson,
  readManifest,
} from "@transitopia/data/paths.ts";
import { archivedFeeds } from "@transitopia/data/gtfs-day.ts";
import { createDb, databaseUrl } from "@transitopia/db/connect.ts";
import { migrate } from "@transitopia/db/migrate.ts";
import { ensurePartitionsFor } from "@transitopia/db/partitions.ts";
import {
  decodeSnapshot,
  isTracked,
  type RtSnapshot,
} from "@transitopia/transit-core/rt/types.ts";
import { vehicleToFix } from "@transitopia/transit-core/ais/fixes.ts";
import type { RtDayChanges } from "@transitopia/transit-core/rt/changes.ts";
import type { DispatchPatch } from "@transitopia/transit-core/dispatch/patch.ts";
import type { ServicePlan } from "@transitopia/transit-core/plan/types.ts";
import { isoDate } from "../dates.ts";
import { Store } from "../store.ts";
import { isServiceDate } from "@transitopia/transit-core/time.ts";
import { CorrectionsRepo } from "../corrections.ts";
import { syncSources } from "../sources.ts";

const args = process.argv.slice(2);
const arg = (name: string) =>
  args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
const varDir = arg("--var") ?? VAR_DIR;
/** A --from/--to date as the hour files' directory name (YYYY-MM-DD); YYYYMMDD is accepted too. */
const dayArg = (name: string): string | undefined => {
  const v = arg(name);
  if (v === undefined) return undefined;
  const m = /^(\d{4})-?(\d{2})-?(\d{2})$/.exec(v);
  if (!m) {
    console.error(`${name} takes a date, YYYY-MM-DD`);
    process.exit(1);
  }
  return `${m[1]}-${m[2]}-${m[3]}`;
};
const fromDay = dayArg("--from");
const toDay = dayArg("--to");
const log = (m: string) => console.log(`[import] ${m}`);
const { db, pool } = createDb(databaseUrl());
await migrate(pool, log);
await syncSources(db);
const rail = await railNetworks();
const store = new Store(db);

/** Our route key → GTFS route_id, from a feed's built plans (the newest version wins). */
async function routeIds(feed: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  try {
    const manifest = await readManifest(feed);
    for (const f of [...manifest.feeds].reverse()) {
      const plan = await readJson<Pick<ServicePlan, "routes">>(
        join(PUBLIC_DIR, f.path),
      );
      for (const r of plan.routes) out.set(r.key, r.gtfsRouteId);
    }
  } catch {
    log(
      "no built plans (var/public/data): route ids stay empty for drawn routes",
    );
  }
  return out;
}

async function* hourFiles(
  dir: string,
): AsyncGenerator<{ label: string; snapshots: RtSnapshot[] }> {
  if (!existsSync(dir)) return;
  for (const day of (await readdir(dir))
    .filter(
      (d) =>
        /^\d{4}-\d{2}-\d{2}$/.test(d)
        && (!fromDay || d >= fromDay)
        && (!toDay || d <= toDay),
    )
    .sort())
    for (const f of (await readdir(join(dir, day))).sort()) {
      const m = /^(\d{2})\.ndjson(\.gz)?$/.exec(f);
      if (!m) continue;
      const buf = await readFile(join(dir, day, f));
      const snapshots: RtSnapshot[] = [];
      for (const line of (m[2] ? gunzipSync(buf) : buf)
        .toString("utf8")
        .split("\n")) {
        if (!line) continue;
        try {
          snapshots.push(decodeSnapshot(line));
        } catch {
          // A half-written last line.
        }
      }
      yield { label: `${day}T${m[1]}`, snapshots };
    }
}

/**
 * Whether a poll is in the database with its positions or fixes. The developer snapshot
 * (infra/backup/backup.sh) has every poll but none of their rows, so a poll alone doesn't count
 * unless it had no vehicles.
 */
async function imported(
  feed: string,
  source: "gtfs-rt" | "ais",
  t: number,
): Promise<boolean> {
  const at = new Date(t);
  const poll = await db
    .selectFrom("rt_polls")
    .select("vehicles")
    .where("feed_id", "=", feed)
    .where("source", "=", source)
    .where("fetched_at", "=", at)
    .executeTakeFirst();
  if (!poll) return false;
  if (!poll.vehicles) return true;
  const row =
    source === "gtfs-rt" ?
      await db
        .selectFrom("rt_positions")
        .select("fetched_at")
        .where("feed_id", "=", feed)
        .where("fetched_at", "=", at)
        .limit(1)
        .executeTakeFirst()
    : await db
        .selectFrom("ais_fixes")
        .select("received_at")
        .where("feed_id", "=", feed)
        .where("received_at", "=", at)
        .limit(1)
        .executeTakeFirst();
  return Boolean(row);
}

/**
 * Whether an hour is in the database, judged by its last poll with vehicles (an empty one counts
 * as imported, and an import stopped part-way has the hour's first polls but not its last).
 */
function hourImported(
  feed: string,
  source: "gtfs-rt" | "ais",
  h: { snapshots: RtSnapshot[] },
): Promise<boolean> {
  const last =
    h.snapshots.findLast((s) => s.vehicles.length) ?? h.snapshots.at(-1)!;
  return imported(feed, source, last.fetchedAt);
}

// Positions and service changes, per feed.
for (const feed of (await readFeeds()).filter((f) => f.realtime)) {
  const dir = join(varDir, "rt-history", feed.id);
  const ids = await routeIds(feed.id);
  let hours = 0;
  let polls = 0;
  for await (const h of hourFiles(dir)) {
    if (!h.snapshots.length || (await hourImported(feed.id, "gtfs-rt", h)))
      continue;
    await ensurePartitionsFor(
      db,
      h.snapshots[0]!.fetchedAt,
      h.snapshots[h.snapshots.length - 1]!.fetchedAt,
    );
    for (const s of h.snapshots) {
      if (await imported(feed.id, "gtfs-rt", s.fetchedAt)) continue;
      await store.recordPositions(
        feed.id,
        s.fetchedAt,
        s.headerTs,
        s.vehicles.map((v) => {
          const tracked = isTracked(v);
          return {
            ...v,
            routeKey: tracked ? v.routeKey : undefined,
            routeId:
              tracked ?
                ids.get(v.routeKey)
              : v.routeKey.slice("gtfs:".length) || undefined,
          };
        }),
      );
      polls++;
    }
    hours++;
  }
  log(`${feed.id} positions: ${polls} polls from ${hours} hours`);

  // Service changes (first and last sighting as recorded).
  const changesDir = join(dir, "changes");
  let tripChanges = 0;
  if (existsSync(changesDir))
    for (const f of (await readdir(changesDir)).filter((f) =>
      /^\d{8}\.json$/.test(f),
    )) {
      const d = await readJson<RtDayChanges>(join(changesDir, f));
      const date = isoDate(d.date);
      const rows = [
        ...Object.entries(d.cancelled).map(([tripId, [first, last]]) => ({
          tripId,
          cancelled: true,
          skipped: [] as string[],
          first,
          last,
        })),
        ...Object.entries(d.skipped).map(([tripId, skipped]) => ({
          tripId,
          cancelled: false,
          skipped,
          first: undefined,
          last: undefined,
        })),
      ];
      for (const r of rows) {
        const seen = new Date(r.first ?? Date.parse(`${date}T12:00:00Z`));
        await db
          .insertInto("trip_changes")
          .values({
            feed_id: feed.id,
            service_date: date,
            trip_id: r.tripId,
            route_id: null,
            cancelled: r.cancelled,
            skipped_stop_ids: r.skipped,
            first_seen: seen,
            last_seen: new Date(r.last ?? seen.getTime()),
          })
          .onConflict((oc) => oc.doNothing())
          .execute();
        tripChanges++;
      }
    }
  log(`${feed.id} trip changes: ${tripChanges}`);

  // GTFS feeds (the data job archives the zips and fills in object keys).
  for (const f of await archivedFeeds(
    feed.id,
    join(varDir, "raw", "gtfs", feed.id),
  ))
    await db
      .insertInto("gtfs_feeds")
      .values({
        feed_id: feed.id,
        version: f.version,
        start_date: isoDate(f.start),
        end_date: isoDate(f.end),
        fetched_at: new Date(),
        sha256: "",
        bytes: 0,
        object_key: null,
      })
      .onConflict((oc) => oc.doNothing())
      .execute();
}

// AIS, per feed with vessels.
for (const feed of (await readFeeds()).filter((f) => f.ais)) {
  let batches = 0;
  for await (const h of hourFiles(join(varDir, "ais-history", feed.id))) {
    if (!h.snapshots.length || (await hourImported(feed.id, "ais", h)))
      continue;
    await ensurePartitionsFor(
      db,
      h.snapshots[0]!.fetchedAt,
      h.snapshots[h.snapshots.length - 1]!.fetchedAt,
    );
    for (const s of h.snapshots) {
      if (await imported(feed.id, "ais", s.fetchedAt)) continue;
      await store.recordAis(feed.id, s.fetchedAt, s.vehicles.map(vehicleToFix));
      batches++;
    }
  }
  log(`${feed.id} AIS: ${batches} batches`);
}

// Dispatch versions, each rail network's.
let versions = 0;
for (const net of rail) {
  const dispatchDir = join(varDir, "dispatch-history", net.network);
  if (!existsSync(dispatchDir)) continue;
  for (const date of (await readdir(dispatchDir)).filter(isServiceDate))
    for (const f of (await readdir(join(dispatchDir, date))).filter((f) =>
      f.endsWith(".json"),
    )) {
      const patch = await readJson<DispatchPatch>(join(dispatchDir, date, f));
      await store.recordDispatchVersion({
        network: net.network,
        date,
        version: f.replace(/\.json$/, ""),
        inputs: patch.summary.inputs,
      });
      versions++;
    }
}
log(`dispatch versions: ${versions}`);

const n = await new CorrectionsRepo(db, rail).importFiles();
log(`corrections: ${n.observationSets} observation sets`);
await db.destroy();
