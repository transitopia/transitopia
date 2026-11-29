// The feature registry in PostgreSQL: reconciliation over feed versions (ranges of refs, IDs kept),
// the admin changes, lookups by ID and ref (and the resolver's fallback to the cycling map), the
// migration's statistics views. Skipped without
// TEST_DATABASE_URL (infra/compose.dev.yml).

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "kysely";
import {
  createTestDb,
  TEST_DATABASE_URL,
  type TestDb,
} from "@transitopia/db/testing.ts";
import { parseKey } from "@transitopia/shared/features.ts";
import type {
  FeedRecords,
  FeedStop,
} from "@transitopia/transit-core/features/reconcile.ts";
import { osmStopsConfig, reconcileConfig } from "../src/config.ts";
import { reconcileVersion } from "../src/features/reconcile.ts";
import {
  childrenOf,
  findFeature,
  lockRegistry,
  mergeFeatures,
  mergeSharedExchanges,
  mergeSharedStops,
  linkOsmStops,
  newExchange,
  resolveKey,
  retire,
  searchFeatures,
  setParent,
} from "../src/features/registry.ts";
import { loadRegistry, registryFromDb } from "../src/features/export.ts";
import { createApp, type AppDeps } from "../src/app.ts";
import { syncSources } from "../src/sources.ts";

const M = 1 / 111_195;
const FEED = { id: "translink", operator: "translink" };

const stop = (
  id: string,
  name: string,
  lat: number,
  more: Partial<FeedStop> = {},
): FeedStop => ({
  id,
  name,
  lon: -123,
  lat: 49 + lat * M,
  station: false,
  nonBus: false,
  ...more,
});

const records = (): FeedRecords => ({
  stops: [
    stop("99939", "Joyce-Collingwood Station", 0, { station: true }),
    stop("11001", "Joyce-Collingwood Station @ Platform 1", 5, {
      parent: "99939",
      nonBus: true,
    }),
    stop("13001", "Blanca Loop @ Bay 1", 5000, { code: "60001" }),
    stop("13002", "Blanca Loop @ Bay 2", 5030, { code: "60002" }),
    stop("14001", "Main St @ 1st Ave", 9000, { code: "70001" }),
  ],
  routes: [{ id: "6612", shortName: "004", longName: "Powell/UBC" }],
});

describe.skipIf(!TEST_DATABASE_URL)("feature registry", () => {
  let t: TestDb;
  const seqs: number[] = [];

  beforeAll(async () => {
    t = await createTestDb();
    await syncSources(t.db);
    for (const [i, version] of ["V1", "V2", "V3"].entries()) {
      const r = await t.db
        .insertInto("gtfs_feeds")
        .values({
          feed_id: "translink",
          version,
          start_date: `2026-10-0${i + 1}`,
          end_date: "2026-12-31",
          fetched_at: new Date(),
          sha256: "x",
          bytes: 1,
          object_key: null,
        })
        .returning("seq")
        .executeTakeFirstOrThrow();
      seqs.push(r.seq);
    }
  });
  afterAll(() => t?.drop());

  it("links feeds to their operators", async () => {
    const f = await t.db
      .selectFrom("feeds")
      .select("operator_id")
      .where("id", "=", "translink")
      .executeTakeFirstOrThrow();
    expect(f.operator_id).toBe("translink");
  });

  it("mints IDs once and carries refs on over feed versions", async () => {
    const first = await reconcileVersion(t.db, {
      feed: FEED,
      version: "V1",
      seq: seqs[0]!,
      prevSeq: undefined,
      records: records(),
      settings: reconcileConfig,
    });
    // A station, an exchange, four stops and a route.
    expect(first.minted).toBe(7);
    const blanca = (await findFeature(t.db, "stop:translink:60001"))!;
    expect(blanca.kind).toBe("stop");
    expect(parseKey(blanca.id)).toMatchObject({ form: "id", kind: "stop" });
    const loop = (await findFeature(t.db, blanca.parentId!))!;
    expect(loop).toMatchObject({ kind: "exchange", name: "Blanca Loop" });

    const second = await reconcileVersion(t.db, {
      feed: FEED,
      version: "V2",
      seq: seqs[1]!,
      prevSeq: seqs[0],
      records: records(),
      settings: reconcileConfig,
    });
    expect(second).toMatchObject({ minted: 0, refsAdded: 0 });
    expect(second.refsExtended).toBe(first.refsAdded);
    const ranges = await sql<{ versions: string }>`
      select distinct versions::text from feature_refs`.execute(t.db);
    expect(ranges.rows.map((r) => r.versions)).toEqual([
      `[${seqs[0]},${seqs[1]! + 1})`,
    ]);
    // The ID with a name suffix, and the stop by its stop_id, find the same stop.
    expect((await findFeature(t.db, `${blanca.id}-60001`))!.id).toBe(blanca.id);
    expect((await findFeature(t.db, "gtfs-stop:translink:13001"))!.id).toBe(
      blanca.id,
    );
    const marked = await t.db
      .selectFrom("gtfs_feeds")
      .select("version")
      .where("reconciled_at", "is not", null)
      .execute();
    expect(marked.map((r) => r.version).sort()).toEqual(["V1", "V2"]);
  });

  it("keeps an admin's containment: Blanca Loop's bays detached, and a new bay with them", async () => {
    const bay1 = (await findFeature(t.db, "stop:translink:60001"))!;
    const bay2 = (await findFeature(t.db, "stop:translink:60002"))!;
    const loop = bay1.parentId!;
    await expect(retire(t.db, loop)).rejects.toThrow(/still has 2 stops/);
    await setParent(t.db, bay1.id, null);
    await setParent(t.db, bay2.id, null);
    await retire(t.db, loop);
    expect(await childrenOf(t.db, loop)).toEqual([]);
    const changes = await t.db
      .selectFrom("feature_changes")
      .select(["feature_id", "action"])
      .orderBy("id")
      .execute();
    expect(changes.map((c) => c.action)).toEqual([
      "set-parent",
      "set-parent",
      "retire",
    ]);

    const v3 = records();
    v3.stops.push(
      stop("13003", "Blanca Loop @ Bay 3", 5060, { code: "60003" }),
    );
    const r = await reconcileVersion(t.db, {
      feed: FEED,
      version: "V3",
      seq: seqs[2]!,
      prevSeq: seqs[1],
      records: v3,
      settings: reconcileConfig,
    });
    expect(r.minted).toBe(1);
    const bay3 = (await findFeature(t.db, "stop:translink:60003"))!;
    expect(bay3.parentId).toBeNull();
    expect((await findFeature(t.db, bay1.id))!.parentId).toBeNull();
  });

  it("refuses containment that isn't a stop in a station or exchange", async () => {
    const station = (await findFeature(t.db, "gtfs-stop:translink:99939"))!;
    const route = (await findFeature(t.db, "gtfs-route:translink:6612"))!;
    const stop = (await findFeature(t.db, "stop:translink:70001"))!;
    await expect(setParent(t.db, station.id, null)).rejects.toThrow(
      /not a stop/,
    );
    await expect(setParent(t.db, stop.id, route.id)).rejects.toThrow(
      /station or exchange/,
    );
    await setParent(t.db, stop.id, station.id);
    expect((await findFeature(t.db, stop.id))!.parentId).toBe(station.id);
  });

  it("follows a route's statistics across feed versions by its feature", async () => {
    const route = (await findFeature(t.db, "gtfs-route:translink:6612"))!;
    expect(route.name).toBe("4");
    for (const [date, version] of [
      ["2026-10-01", "V1"],
      ["2026-10-02", "V2"],
    ] as const)
      await t.db
        .insertInto("route_stats_daily")
        .values({
          feed_id: "translink",
          service_date: date,
          route_id: "6612",
          route_short_name: "004",
          direction_id: 0,
          band: "all",
          metrics: "{}",
          coverage: 1,
          stats_version: 1,
          feed_version: version,
        })
        .execute();
    const rows = await sql<{ route: string; service_date: string }>`
      select route, service_date from route_stats_daily_by_feature order by service_date`.execute(
      t.db,
    );
    expect(rows.rows).toEqual([
      { route: route.id, service_date: "2026-10-01" },
      { route: route.id, service_date: "2026-10-02" },
    ]);
  });

  it("makes an exchange of stops, and merges duplicates with one-hop redirects", async () => {
    const bay1 = (await findFeature(t.db, "stop:translink:60001"))!;
    const bay2 = (await findFeature(t.db, "stop:translink:60002"))!;
    const ex = await newExchange(t.db, "Blanca Loop", [bay1.id, bay2.id]);
    expect((await childrenOf(t.db, ex)).map((c) => c.id).sort()).toEqual(
      [bay1.id, bay2.id].sort(),
    );
    const ex2 = await newExchange(t.db, "Blanca Loop (again)", [bay1.id]);
    await mergeFeatures(t.db, ex2, ex);
    // Its stop moved with it, and its ID redirects.
    expect((await findFeature(t.db, bay1.id))!.parentId).toBe(ex);
    expect(await findFeature(t.db, ex2)).toMatchObject({
      id: ex,
      redirectedFrom: ex2,
    });
    await expect(mergeFeatures(t.db, ex, ex2)).rejects.toThrow(
      /merge into that/,
    );
    await expect(mergeFeatures(t.db, ex, bay1.id)).rejects.toThrow(/exchange/);
    // Nor into a retired one: its stops would sit in a place that isn't one.
    const ex3 = await newExchange(t.db, "Spare", [bay2.id]);
    await setParent(t.db, bay2.id, ex);
    await retire(t.db, ex3);
    const ex4 = await newExchange(t.db, "Another", [bay2.id]);
    await expect(mergeFeatures(t.db, ex4, ex3)).rejects.toThrow(/retired/);
    expect((await searchFeatures(t.db, "blanca")).map((f) => f.kind)).toContain(
      "exchange",
    );
  });

  it("resolves keys for the API, by date for GTFS refs", async () => {
    const r = await resolveKey(t.db, "stop:translink:70001", "20261002");
    expect(r).toMatchObject({ kind: "stop", suffix: "70001" });
    expect(r !== "unminted" && r?.bbox).toBeTruthy();
    expect(await resolveKey(t.db, "osm-way:1")).toBe("unminted");
    expect(await resolveKey(t.db, "sn-00000000")).toBeUndefined();
  });

  it("answers an OSM ref the registry has no feature for from the cycling map", async () => {
    const app = createApp({
      service: { handle: async () => ({ status: 404, headers: {}, body: "" }) },
      auth: {},
      env: { allowedOrigins: [] },
      db: t.db,
      cycling: async (key: string) =>
        key === "osm-way:10" ?
          {
            key: "osm-way:9",
            kind: "cycling-way",
            name: "Seaside",
            centroid: [-123.1, 49.26],
            bbox: [-123.1, 49.25, -123.1, 49.27],
          }
        : undefined,
    } as unknown as AppDeps);
    const r = await app.request("/features/osm-way:10");
    expect(r.status).toBe(200);
    expect(r.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(await r.json()).toEqual({
      unminted: true,
      key: "osm-way:9",
      kind: "cycling-way",
      name: "Seaside",
      centroid: [-123.1, 49.26],
      bbox: [-123.1, 49.25, -123.1, 49.27],
      refs: ["osm-way:10"],
    });
    const unknown = await app.request("/features/osm-way:11");
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ unminted: true });
    expect((await app.request("/features/sn-00000000")).status).toBe(404);
  });

  it("round-trips the registry through its export", async () => {
    const before = await registryFromDb(t.db);
    await loadRegistry(t.db, before);
    const after = await registryFromDb(t.db);
    expect(after.features).toEqual(before.features);
    expect(after.refs).toEqual(before.refs);
    expect(after.versions.map((v) => [v.version, v.seq])).toEqual(
      before.versions.map((v) => [v.version, v.seq]),
    );
  });
});

describe.skipIf(!TEST_DATABASE_URL)(
  "feature registry across feed versions",
  () => {
    let t: TestDb;
    const seqs: number[] = [];

    beforeAll(async () => {
      t = await createTestDb();
      await syncSources(t.db);
      for (const [i, version] of ["W1", "W2"].entries()) {
        const r = await t.db
          .insertInto("gtfs_feeds")
          .values({
            feed_id: "translink",
            version,
            start_date: `2026-11-0${i + 1}`,
            end_date: "2026-12-31",
            fetched_at: new Date(Date.UTC(2026, 10, i + 1)),
            sha256: "x",
            bytes: 1,
            object_key: null,
          })
          .returning("seq")
          .executeTakeFirstOrThrow();
        seqs.push(r.seq);
      }
    });
    afterAll(() => t?.drop());

    const version = (
      i: number,
      stops: FeedStop[],
    ): Parameters<typeof reconcileVersion>[1] => ({
      feed: FEED,
      version: `W${i + 1}`,
      seq: seqs[i]!,
      prevSeq: i ? seqs[i - 1] : undefined,
      records: { stops, routes: [] },
      settings: reconcileConfig,
    });

    it("keeps a station of standalone stops, and names a merged stop by its newest code", async () => {
      await reconcileVersion(
        t.db,
        version(0, [
          stop("12500", "Mission City Station @ West Coast Express", 0, {
            code: "57900",
            nonBus: true,
          }),
          stop("14001", "Main St @ 1st Ave", 9000, { code: "50100" }),
        ]),
      );
      const station = (await findFeature(t.db, "gtfs-stop:translink:12500"))!
        .parentId!;
      const old = (await findFeature(t.db, "stop:translink:50100"))!;

      // Both stops come back with new ids and codes.
      const r = await reconcileVersion(
        t.db,
        version(1, [
          stop("13600", "Mission City Station @ West Coast Express", 20, {
            code: "58000",
            nonBus: true,
          }),
          stop("15001", "Main St @ 1st Ave", 9010, { code: "70200" }),
        ]),
      );
      // Two stops, no second Mission City station.
      expect(r.minted).toBe(2);
      expect(
        (await findFeature(t.db, "gtfs-stop:translink:13600"))!.parentId,
      ).toBe(station);
      const flags = await t.db
        .selectFrom("feature_flags")
        .select("reason")
        .execute();
      expect(flags.map((f) => f.reason)).not.toContain("cross-feed-name-match");

      // An admin merges the renumbered stop into the old one: the resolver names it by the code it
      // has now, as the places files do, not the alphabetically first.
      const renumbered = (await findFeature(t.db, "stop:translink:70200"))!;
      await mergeFeatures(t.db, renumbered.id, old.id);
      const resolved = await resolveKey(t.db, old.id);
      expect(resolved).toMatchObject({ suffix: "70200" });
    });
  },
);

describe.skipIf(!TEST_DATABASE_URL)(
  "stops several feeds share (docs/DESIGN.md#shared-stops)",
  () => {
    let t: TestDb;
    const seq = new Map<string, number>();
    const FV = { id: "bc-transit-fraser-valley", operator: "bc-transit" };

    beforeAll(async () => {
      t = await createTestDb();
      await syncSources(t.db);
      for (const [feed, version] of [
        ["translink", "T1"],
        ["bc-transit-fraser-valley", "F1"],
        ["bc-transit-fraser-valley", "F2"],
      ] as const) {
        const r = await t.db
          .insertInto("gtfs_feeds")
          .values({
            feed_id: feed,
            version,
            start_date: "2026-11-01",
            end_date: "2026-12-31",
            fetched_at: new Date(),
            sha256: "x",
            bytes: 1,
            object_key: null,
          })
          .returning("seq")
          .executeTakeFirstOrThrow();
        seq.set(version, r.seq);
      }
    });
    afterAll(() => t?.drop());

    const translinkBay = stop("11805", "Carvolth Exchange @ Bay 1", 0, {
      code: "61709",
    });
    const fvBay = (lat = 7) =>
      stop("120054", "Carvolth Exch Bay 1", lat, { code: "120054" });

    it("merges stops minted apart into the older, and later versions keep them together", async () => {
      // Matching off, as before the rule: two features.
      const off = {
        ...reconcileConfig,
        sharedStopM: 0,
        sharedStopCodeM: 0,
        exchangeMatchM: 0,
      };
      await reconcileVersion(t.db, {
        feed: FEED,
        version: "T1",
        seq: seq.get("T1")!,
        prevSeq: undefined,
        records: { stops: [translinkBay], routes: [] },
        settings: off,
      });
      await reconcileVersion(t.db, {
        feed: FV,
        version: "F1",
        seq: seq.get("F1")!,
        prevSeq: undefined,
        records: { stops: [fvBay()], routes: [] },
        settings: off,
      });
      const a = (await findFeature(t.db, "stop:translink:61709"))!;
      const b = (await findFeature(
        t.db,
        "stop:bc-transit-fraser-valley:120054",
      ))!;
      expect(a.id).not.toBe(b.id);
      // Each feed minted a Carvolth Exchange of its own.
      expect(a.parentId).not.toBe(b.parentId);

      const { exchanges, merges } = await t.db
        .transaction()
        .execute(async (tx) => {
          await lockRegistry(tx);
          return {
            exchanges: await mergeSharedExchanges(tx, reconcileConfig),
            merges: await mergeSharedStops(tx, reconcileConfig),
          };
        });
      // One bay each: the survivor is the first by ID.
      const [kept, gone] = [a.parentId!, b.parentId!].sort();
      expect(exchanges).toEqual([
        { from: gone, into: kept, m: expect.any(Number) },
      ]);
      expect((await findFeature(t.db, gone!))!.id).toBe(kept);
      // In one exchange now: no grouping flag.
      expect(
        await t.db
          .selectFrom("feature_flags")
          .select("reason")
          .where("reason", "=", "grouping-differs")
          .execute(),
      ).toEqual([]);
      expect(merges).toEqual([{ from: b.id, into: a.id, match: "near", m: 7 }]);
      expect(
        (await findFeature(t.db, "stop:bc-transit-fraser-valley:120054"))!.id,
      ).toBe(a.id);
      expect(await findFeature(t.db, b.id)).toMatchObject({
        id: a.id,
        redirectedFrom: b.id,
      });
      const resolved = await resolveKey(t.db, a.id);
      expect(resolved && resolved !== "unminted" && resolved.refs).toEqual([
        "gtfs-stop:bc-transit-fraser-valley:120054",
        "gtfs-stop:translink:11805",
        "stop:bc-transit-fraser-valley:120054",
        "stop:translink:61709",
      ]);

      // The Fraser Valley's next version finds it by its refs, and leaves its name and position
      // to TransLink's, its home feed.
      const r = await reconcileVersion(t.db, {
        feed: FV,
        version: "F2",
        seq: seq.get("F2")!,
        prevSeq: seq.get("F1"),
        records: { stops: [fvBay(8)], routes: [] },
        settings: reconcileConfig,
      });
      expect(r).toMatchObject({ minted: 0, updated: 0 });
      expect(await findFeature(t.db, "stop:translink:61709")).toMatchObject({
        name: "Carvolth Exchange @ Bay 1",
        feedId: "translink",
      });
      // Nothing more to merge.
      const again = await t.db.transaction().execute(async (tx) => {
        await lockRegistry(tx);
        return mergeSharedStops(tx, reconcileConfig);
      });
      expect(again).toEqual([]);
    });

    it("puts a merged stop in the exchange its twin was in, when it was in none", async () => {
      const off = {
        ...reconcileConfig,
        sharedStopM: 0,
        sharedStopCodeM: 0,
        exchangeMatchM: 0,
      };
      // F2's version: TransLink's street stop is older than the Fraser Valley's bay beside it.
      await reconcileVersion(t.db, {
        feed: FV,
        version: "F2",
        seq: seq.get("F2")!,
        prevSeq: seq.get("F1"),
        records: {
          stops: [
            fvBay(8),
            stop("130001", "Aldergrove Exch Bay 1", 3000, { code: "130001" }),
            stop("130002", "Aldergrove Exch Bay 2", 3030, { code: "130002" }),
          ],
          routes: [],
        },
        settings: off,
      });
      const bay = (await findFeature(
        t.db,
        "stop:bc-transit-fraser-valley:130001",
      ))!;
      expect(bay.parentId).not.toBeNull();
      // A TransLink street stop 5 m away, minted (by hand here) in an earlier version.
      const tlSeq = seq.get("T1")!;
      await t.db
        .insertInto("features")
        .values({
          id: "st-aaaaaaaa",
          kind: "stop",
          operator_id: "translink",
          feed_id: "translink",
          parent_id: null,
          name: "Westbound Aldergrove @ 1st",
          geom: sql`ST_SetSRID(ST_MakePoint(-123, ${49 + 3005 * M}), 4326)::geography`,
        })
        .execute();
      await t.db
        .insertInto("feature_refs")
        .values({
          feature_id: "st-aaaaaaaa",
          scheme: "gtfs-stop",
          namespace: "translink",
          ref: "99999",
          versions: `[${tlSeq},${tlSeq + 1})`,
          origin: "reconcile",
        })
        .execute();
      const merges = await t.db.transaction().execute(async (tx) => {
        await lockRegistry(tx);
        return mergeSharedStops(tx, reconcileConfig);
      });
      expect(merges).toEqual([
        { from: bay.id, into: "st-aaaaaaaa", match: "near", m: 5 },
      ]);
      expect(await findFeature(t.db, "st-aaaaaaaa")).toMatchObject({
        parentId: bay.parentId,
      });
      const flags = await t.db
        .selectFrom("feature_flags")
        .select("reason")
        .where("feature_id", "=", "st-aaaaaaaa")
        .execute();
      expect(flags.map((f) => f.reason)).toEqual(["shared-stop"]);
    });

    it("records each stop's OSM node (docs/DESIGN.md#osm-bus-stops)", async () => {
      const node = (id: number, lat: number, ref: string) => ({
        id,
        lon: -123,
        lat: 49 + lat * M,
        tags: { ref },
      });
      const link = (osm: Map<string, ReturnType<typeof node>[]>) =>
        t.db.transaction().execute(async (tx) => {
          await lockRegistry(tx);
          return linkOsmStops(tx, osm, osmStopsConfig);
        });
      const carvolth = (await findFeature(t.db, "stop:translink:61709"))!;
      const osmRefs = () =>
        t.db
          .selectFrom("feature_refs")
          .select(["feature_id", "ref", "origin"])
          .where("scheme", "=", "osm-node")
          .orderBy("ref")
          .execute();
      // The node an admin gave Aldergrove's bay 2 stays theirs.
      const bay2 = (await findFeature(
        t.db,
        "stop:bc-transit-fraser-valley:130002",
      ))!;
      await t.db
        .insertInto("feature_refs")
        .values({
          feature_id: bay2.id,
          scheme: "osm-node",
          ref: "40",
          origin: "admin",
        })
        .execute();
      // TransLink's street stop beside it, with a stop code.
      const tlSeq = seq.get("T1")!;
      await t.db
        .insertInto("feature_refs")
        .values({
          feature_id: "st-aaaaaaaa",
          scheme: "stop",
          namespace: "translink",
          ref: "99999",
          versions: `[${tlSeq},${tlSeq + 1})`,
          origin: "reconcile",
        })
        .execute();
      // One node with both codes, between two stops that are still apart: ambiguous.
      const both = node(50, 3020, "99999;130002");
      expect(
        await link(
          new Map([
            ["translink", [node(10, 2, "61709"), both]],
            [
              "bc-transit-fraser-valley",
              // Carvolth bay 1 in this feed too; Aldergrove bay 1, now st-aaaaaaaa, matches the
              // admin's node.
              [node(30, 8, "120054"), node(40, 3002, "130001"), both],
            ],
          ]),
        ),
      ).toEqual({ added: 2, removed: 0, ambiguous: 1 });
      expect(await osmRefs()).toEqual([
        { feature_id: carvolth.id, ref: "10", origin: "reconcile" },
        { feature_id: carvolth.id, ref: "30", origin: "reconcile" },
        { feature_id: bay2.id, ref: "40", origin: "admin" },
      ]);
      expect(await findFeature(t.db, "osm-node:10")).toMatchObject({
        id: carvolth.id,
      });
      // TransLink's node moved out of range. Without the Fraser Valley's OSM stops, Carvolth bay 1
      // (a stop of both) keeps its refs; with them, the moved node's ref goes.
      const moved = node(10, 500, "61709");
      expect(await link(new Map([["translink", [moved]]]))).toEqual({
        added: 0,
        removed: 0,
        ambiguous: 0,
      });
      expect(
        await link(
          new Map([
            ["translink", [moved]],
            ["bc-transit-fraser-valley", [node(30, 8, "120054")]],
          ]),
        ),
      ).toEqual({ added: 0, removed: 1, ambiguous: 0 });
      expect((await osmRefs()).map((r) => r.ref)).toEqual(["30", "40"]);
    });
  },
);

describe.skipIf(!TEST_DATABASE_URL)(
  "twin stops (docs/DESIGN.md#twin-stops)",
  () => {
    let t: TestDb;
    const seqs: number[] = [];

    beforeAll(async () => {
      t = await createTestDb();
      await syncSources(t.db);
      for (const [i, version] of ["T1", "T2"].entries()) {
        const r = await t.db
          .insertInto("gtfs_feeds")
          .values({
            feed_id: "translink",
            version,
            start_date: `2026-11-0${i + 1}`,
            end_date: "2026-12-31",
            fetched_at: new Date(Date.UTC(2026, 10, i + 1)),
            sha256: "x",
            bytes: 1,
            object_key: null,
          })
          .returning("seq")
          .executeTakeFirstOrThrow();
        seqs.push(r.seq);
      }
    });
    afterAll(() => t?.drop());

    it("merges twins minted apart once the feed has sameNameStopsM, recorded as a merge", async () => {
      const stops = [
        stop("5864", "NB Ogden RD @ 34 AV SE", 0, { code: "5864" }),
        stop("9941", "NB Ogden RD @ 34 AV SE", 3, { code: "9941" }),
      ];
      const first = await reconcileVersion(t.db, {
        feed: FEED,
        version: "T1",
        seq: seqs[0]!,
        prevSeq: undefined,
        records: { stops, routes: [] },
        settings: reconcileConfig,
      });
      expect(first).toMatchObject({ minted: 2, merged: 0 });
      const a = (await findFeature(t.db, "stop:translink:5864"))!;
      const b = (await findFeature(t.db, "stop:translink:9941"))!;
      expect(b.id).not.toBe(a.id);

      const second = await reconcileVersion(t.db, {
        feed: { ...FEED, sameNameStopsM: 8 },
        version: "T2",
        seq: seqs[1]!,
        prevSeq: seqs[0],
        records: { stops, routes: [] },
        settings: reconcileConfig,
      });
      expect(second).toMatchObject({ minted: 0, merged: 1 });
      expect((await findFeature(t.db, "stop:translink:9941"))!.id).toBe(a.id);
      // The old ID redirects to the first stop's.
      expect((await findFeature(t.db, b.id))!.id).toBe(a.id);
      const change = await t.db
        .selectFrom("feature_changes")
        .select(["action", "after"])
        .where("feature_id", "=", b.id)
        .executeTakeFirstOrThrow();
      expect(change).toMatchObject({
        action: "merge",
        after: { mergedInto: a.id, twin: true },
      });
    });
  },
);
