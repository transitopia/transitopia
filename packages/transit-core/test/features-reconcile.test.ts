import { describe, expect, it } from "vitest";
import {
  reconcile,
  routeName,
  sharedStopMatch,
  sharedExchangeMerges,
  sharedStopMerges,
  twinStopGroups,
  type SharedStop,
  type Decisions,
  type FeedRecords,
  type FeedStop,
  type GtfsFeatureKind,
  type RegistryFeature,
  type RegistryRef,
  type RegistrySnapshot,
} from "../src/features/reconcile.ts";

const settings = {
  stopNameMatchM: 50,
  stopMovedFarM: 300,
  disappearedNearM: 50,
  stationMatchM: 300,
  exchangeReplacedM: 250,
  exchangeMatchM: 250,
  sharedStopCodeM: 150,
  sharedStopM: 10,
};

/** About 1 m of latitude, in degrees. */
const M = 1 / 111_195;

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

/** The registry in memory, with the decisions applied as the server applies them. */
class Registry {
  features = new Map<string, RegistryFeature>();
  refs: (RegistryRef & { upper: number })[] = [];
  flags: Decisions["flags"] = [];
  private n = 0;
  private prev: number | undefined;

  snapshot(): RegistrySnapshot {
    const latest = new Map<string, RegistryRef>();
    for (const r of this.refs) {
      const k = `${r.scheme}\0${r.value}`;
      const l = latest.get(k);
      if (!l || r.upper > l.upper) latest.set(k, r);
    }
    // As loadSnapshot: a station's feeds are its refs' and the stops inside it.
    const feeds = (id: string) =>
      (
        this.refs.some((r) => r.featureId === id && r.scheme === "gtfs-stop")
        || [...this.features.values()].some(
          (f) => f.parentId === id && f.feedId === "f",
        )
      ) ?
        ["f"]
      : [];
    return {
      features: [...this.features.values()].map((f) =>
        f.kind === "station" ? { ...f, feeds: feeds(f.id) } : { ...f },
      ),
      refs: [...latest.values()].map((r) => ({ ...r })),
      shared: [],
    };
  }

  private readonly routeKey: "name" | "route_id" | undefined;
  /** feed.json → sameNameStopsM (docs/DESIGN.md#twin-stops). */
  sameNameStopsM: number | undefined;

  constructor(routeKey?: "name" | "route_id", sameNameStopsM?: number) {
    this.routeKey = routeKey;
    this.sameNameStopsM = sameNameStopsM;
  }

  run(seq: number, records: FeedRecords): Decisions {
    const d = reconcile({
      feed: "f",
      operator: "op",
      routeKey: this.routeKey,
      sameNameStopsM: this.sameNameStopsM,
      seq,
      prevSeq: this.prev,
      records,
      snapshot: this.snapshot(),
      settings,
      mint: (kind: GtfsFeatureKind) =>
        `${kind}-${String(++this.n).padStart(3, "0")}`,
    });
    for (const m of d.mint)
      this.features.set(m.id, {
        id: m.id,
        kind: m.kind,
        name: m.name,
        status: "active",
        ...(m.lon !== null ? { lon: m.lon, lat: m.lat! } : {}),
        ...(m.parentId ? { parentId: m.parentId } : {}),
        ...(m.feedId ? { feedId: m.feedId } : {}),
      });
    for (const id of d.reactivate) this.features.get(id)!.status = "active";
    for (const u of d.update) {
      const f = this.features.get(u.id)!;
      if (u.name !== undefined) f.name = u.name;
      if (u.lon !== undefined) Object.assign(f, { lon: u.lon, lat: u.lat });
    }
    for (const e of d.extendRefs)
      this.refs.find((r) => r.rowId === e.rowId)!.upper = e.upper;
    for (const r of d.insertRefs)
      this.refs.push({ ...r, rowId: this.refs.length + 1 });
    this.flags.push(...d.flags);
    // As mergeInto: the refs move, the feature redirects.
    for (const m of d.merge) {
      this.features.get(m.from)!.status = "merged";
      for (const r of this.refs)
        if (r.featureId === m.from) r.featureId = m.into;
    }
    this.prev = seq;
    return d;
  }

  /** The feature a ref names in a version. */
  at(scheme: string, value: string, seq: number): RegistryFeature | undefined {
    const r = this.refs.find(
      (r) =>
        r.scheme === scheme
        && r.value === value
        && r.lower <= seq
        && seq < r.upper,
    );
    return r && this.features.get(r.featureId);
  }
}

const base = (): FeedRecords => ({
  stops: [
    stop("99901", "Joyce-Collingwood Station", 0, { station: true }),
    stop("11001", "Joyce-Collingwood Station @ Platform 1", 5, {
      parent: "99901",
      nonBus: true,
    }),
    stop("11002", "Joyce-Collingwood Station @ Platform 2", 10, {
      parent: "99901",
      nonBus: true,
    }),
    stop("12001", "Joyce Station @ Bay 1", 60, { code: "50001" }),
    stop("13001", "UBC Exchange @ Bay 1", 5000, { code: "60001" }),
    stop("13002", "UBC Exchange @ Bay 2", 5030, { code: "60002" }),
    stop("14001", "Main St @ 1st Ave", 9000, { code: "70001" }),
  ],
  routes: [
    { id: "6612", shortName: "099", longName: "UBC/Commercial-Broadway" },
    { id: "30052", shortName: "", longName: "Expo Line" },
  ],
});

describe("reconcile", () => {
  it("mints every stop, station, exchange and route on a first run, with their parents", () => {
    const reg = new Registry();
    const d = reg.run(1, base());
    const kinds = d.mint.map((m) => m.kind).sort();
    expect(kinds).toEqual([
      "exchange",
      "route",
      "route",
      "station",
      "stop",
      "stop",
      "stop",
      "stop",
      "stop",
      "stop",
    ]);
    const station = reg.at("gtfs-stop", "99901", 1)!;
    expect(station).toMatchObject({
      kind: "station",
      name: "Joyce-Collingwood",
    });
    expect(reg.at("gtfs-stop", "11001", 1)!.parentId).toBe(station.id);
    // A bay beside a station is the station's.
    expect(reg.at("gtfs-stop", "12001", 1)!.parentId).toBe(station.id);
    const ubc = reg.at("gtfs-stop", "13001", 1)!.parentId!;
    expect(reg.features.get(ubc)).toMatchObject({
      kind: "exchange",
      name: "UBC Exchange",
    });
    expect(reg.at("stop", "60002", 1)!.parentId).toBe(ubc);
    expect(reg.at("gtfs-stop", "14001", 1)!.parentId).toBeUndefined();
    expect(reg.at("gtfs-route", "6612", 1)!.name).toBe("99");
    expect(reg.at("gtfs-route", "30052", 1)!.name).toBe("Expo Line");
    // Stations and exchanges come before the stops inside them.
    const order = d.mint.map((m) => m.id);
    expect(order.indexOf(ubc)).toBeLessThan(
      order.indexOf(reg.at("gtfs-stop", "13001", 1)!.id),
    );
    expect(reg.flags).toEqual([]);
  });

  it("carries every ref on into an unchanged version, and is idempotent", () => {
    const reg = new Registry();
    const first = reg.run(1, base());
    const d = reg.run(3, base());
    expect(d.mint).toEqual([]);
    expect(d.insertRefs).toEqual([]);
    expect(d.update).toEqual([]);
    expect(d.extendRefs).toHaveLength(first.insertRefs.length);
    expect(reg.refs.every((r) => r.lower === 1 && r.upper === 4)).toBe(true);
    const again = reg.run(3, base());
    expect(again).toEqual({
      mint: [],
      update: [],
      extendRefs: [],
      insertRefs: [],
      reactivate: [],
      merge: [],
      flags: [],
    });
  });

  it("keeps a stop whose stop_id changed by its stop code", () => {
    const reg = new Registry();
    reg.run(1, base());
    const before = reg.at("gtfs-stop", "14001", 1)!;
    const v2 = base();
    v2.stops = v2.stops.map((s) =>
      s.id === "14001" ? { ...s, id: "14999", name: "Main St @ 1 Ave" } : s,
    );
    const d = reg.run(2, v2);
    expect(d.mint).toEqual([]);
    expect(reg.at("gtfs-stop", "14999", 2)).toBe(before);
    expect(before.name).toBe("Main St @ 1 Ave");
    // The old stop_id's range ends; the code's carries on.
    expect(reg.at("gtfs-stop", "14001", 2)).toBeUndefined();
    expect(reg.refs.find((r) => r.value === "70001")).toMatchObject({
      lower: 1,
      upper: 3,
    });
  });

  it("opens a new range when a ref comes back after a gap", () => {
    const reg = new Registry();
    reg.run(1, base());
    const f = reg.at("gtfs-stop", "14001", 1)!;
    const without = base();
    without.stops = without.stops.filter((s) => s.id !== "14001");
    reg.run(2, without);
    reg.run(3, base());
    expect(reg.at("gtfs-stop", "14001", 3)).toBe(f);
    expect(
      reg.refs
        .filter((r) => r.value === "14001")
        .map((r) => [r.lower, r.upper]),
    ).toEqual([
      [1, 2],
      [3, 4],
    ]);
  });

  it("puts a new bay in its exchange, or in none once an admin detached the others", () => {
    const reg = new Registry();
    reg.run(1, base());
    const ubc = reg.at("gtfs-stop", "13001", 1)!.parentId!;
    const v2 = base();
    v2.stops.push(
      stop("13003", "UBC Exchange @ Bay 3", 5060, { code: "60003" }),
    );
    expect(reg.run(2, v2).mint.map((m) => m.kind)).toEqual(["stop"]);
    expect(reg.at("gtfs-stop", "13003", 2)!.parentId).toBe(ubc);

    // Blanca Loop: an admin detaches its bays and retires the exchange.
    for (const id of ["13001", "13002", "13003"])
      delete reg.at("gtfs-stop", id, 2)!.parentId;
    reg.features.get(ubc)!.status = "retired";
    const v3 = structuredClone(v2);
    v3.stops.push(
      stop("13004", "UBC Exchange @ Bay 4", 5090, { code: "60004" }),
    );
    expect(reg.run(3, v3).mint.map((m) => m.kind)).toEqual(["stop"]);
    expect(reg.at("gtfs-stop", "13004", 3)!.parentId).toBeUndefined();
    expect(reg.flags).toEqual([]);
  });

  it("flags a new exchange beside one whose bays were all renumbered", () => {
    const reg = new Registry();
    reg.run(1, base());
    const ubc = reg.at("gtfs-stop", "13001", 1)!.parentId!;
    const v2 = base();
    v2.stops = v2.stops.map((s) =>
      s.code?.startsWith("6") ?
        { ...s, id: `x${s.id}`, code: `9${s.code}`, lat: s.lat + 10 * M }
      : s,
    );
    const d = reg.run(2, v2);
    const ex = d.mint.find((m) => m.kind === "exchange")!;
    expect(ex).toBeDefined();
    expect(reg.flags.filter((f) => f.reason === "exchange-replaced")).toEqual([
      expect.objectContaining({ featureId: ex.id, candidates: [ubc] }),
    ]);
    // Each renumbered bay is also beside the bay it replaced.
    expect(
      reg.flags.filter((f) => f.reason === "disappeared-nearby"),
    ).toHaveLength(2);
  });

  it("flags a stop code that moved far, and a new stop beside one that disappeared", () => {
    const reg = new Registry();
    reg.run(1, base());
    const main = reg.at("gtfs-stop", "14001", 1)!;
    const v2 = base();
    v2.stops = v2.stops.map((s) =>
      s.id === "14001" ? { ...s, lat: s.lat + 1000 * M } : s,
    );
    reg.run(2, v2);
    expect(reg.flags).toEqual([
      expect.objectContaining({ featureId: main.id, reason: "code-moved-far" }),
    ]);
    reg.flags = [];
    const v3 = base();
    v3.stops = v3.stops.map((s) =>
      s.id === "14001" ? { ...s, id: "15001", code: "80001" } : s,
    );
    const d = reg.run(3, v3);
    expect(d.mint.map((m) => m.kind)).toEqual(["stop"]);
    expect(reg.flags).toEqual([]);
  });

  it("merges a standalone rail stop into the station of the same name", () => {
    const reg = new Registry();
    const v = base();
    v.stops.push(
      stop("12138", "Joyce-Collingwood Station @ West Coast Express", 100, {
        code: "57893",
        nonBus: true,
      }),
    );
    reg.run(1, v);
    expect(reg.at("gtfs-stop", "12138", 1)!.parentId).toBe(
      reg.at("gtfs-stop", "99901", 1)!.id,
    );
  });

  it("keeps a station of standalone stops when their ids and codes change", () => {
    const reg = new Registry();
    const wce = (id: string, code: string, lat: number): FeedRecords => ({
      stops: [
        stop(id, "Mission City Station @ West Coast Express", lat, {
          code,
          nonBus: true,
        }),
      ],
      routes: [],
    });
    reg.run(1, wce("12500", "57900", 0));
    const station = reg.features.get(
      reg.at("gtfs-stop", "12500", 1)!.parentId!,
    )!;
    expect(station).toMatchObject({ kind: "station", name: "Mission City" });
    const d = reg.run(2, wce("13600", "58000", 20));
    expect(d.mint.map((m) => m.kind)).toEqual(["stop"]);
    expect(reg.at("gtfs-stop", "13600", 2)!.parentId).toBe(station.id);
    expect(reg.flags.map((f) => f.reason)).not.toContain(
      "cross-feed-name-match",
    );
  });

  it("reactivates a retired stop whose stop_id comes back, and flags it", () => {
    const reg = new Registry();
    reg.run(1, base());
    const main = reg.at("gtfs-stop", "14001", 1)!;
    const without = base();
    without.stops = without.stops.filter((s) => s.id !== "14001");
    reg.run(2, without);
    // An admin retires the stop that disappeared.
    main.status = "retired";
    const d = reg.run(3, base());
    expect(d.mint).toEqual([]);
    expect(d.reactivate).toEqual([main.id]);
    expect(reg.at("gtfs-stop", "14001", 3)).toBe(main);
    expect(main.status).toBe("active");
    expect(reg.flags).toEqual([
      expect.objectContaining({
        featureId: main.id,
        reason: "retired-returned",
      }),
    ]);
  });

  it("keeps a route by its name when its route_id changes", () => {
    const reg = new Registry();
    reg.run(1, base());
    const r = reg.at("gtfs-route", "6612", 1)!;
    const v2 = base();
    v2.routes[0] = { ...v2.routes[0]!, id: "7000" };
    expect(reg.run(2, v2).mint).toEqual([]);
    expect(reg.at("gtfs-route", "7000", 2)).toBe(r);
  });

  it("keeps routes by route_id in a feed keyed by it, whatever their names", () => {
    const reg = new Registry("route_id");
    const v1 = {
      stops: [],
      routes: [
        { id: "1-COM", shortName: "1", longName: "Comox Mall" },
        { id: "1-CAM", shortName: "1", longName: "Campbellton" },
      ],
    };
    expect(reg.run(1, v1).mint.map((m) => m.name)).toEqual(["1", "1"]);
    const com = reg.at("gtfs-route", "1-COM", 1)!;
    expect(reg.at("gtfs-route", "1-CAM", 1)).not.toBe(com);
    // Renumbered, the same route_id is the same route; a new route_id is a new one.
    const v2 = {
      stops: [],
      routes: [
        { id: "1-COM", shortName: "10", longName: "Comox Mall" },
        { id: "2-CAM", shortName: "1", longName: "Campbellton" },
      ],
    };
    expect(reg.run(2, v2).mint.map((m) => m.name)).toEqual(["1"]);
    expect(reg.at("gtfs-route", "1-COM", 2)).toBe(com);
    expect(com.name).toBe("10");
  });
});

describe("routeName", () => {
  it("drops leading zeros and falls back to the long name", () => {
    expect(routeName({ id: "1", shortName: "099", longName: "" })).toBe("99");
    expect(routeName({ id: "1", shortName: "R1", longName: "" })).toBe("R1");
    expect(routeName({ id: "1", shortName: "", longName: "Expo Line" })).toBe(
      "Expo Line",
    );
  });
});

describe("shared stops (docs/DESIGN.md#shared-stops)", () => {
  const at = (
    id: string,
    name: string,
    lat: number,
    feeds: SharedStop["feeds"],
  ): SharedStop => ({ id, name, lon: -123, lat: 49 + lat * M, feeds });
  const tl = (code: string) => ({
    feed: "translink",
    operator: "translink",
    code,
  });
  const fv = (code: string) => ({
    feed: "bc-transit-fraser-valley",
    operator: "bc-transit",
    code,
  });
  const vic = (code: string) => ({
    feed: "bc-transit-victoria",
    operator: "bc-transit",
    code,
  });

  it("matches another operator's stop within sharedStopM, unless their bay numbers differ", () => {
    const a = at("a", "Mission City Station @ Bay 1", 0, [tl("60979")]);
    expect(
      sharedStopMatch(
        a,
        at("b", "Mission City Stn Bay 1", 4, [fv("120092")]),
        settings,
      ),
    ).toBe("near");
    // Not a bay at all: the same stop.
    expect(
      sharedStopMatch(
        a,
        at("b", "Gatineau Pl at Lougheed Stn", 5, [fv("1")]),
        settings,
      ),
    ).toBe("near");
    expect(
      sharedStopMatch(
        a,
        at("b", "Mission City Stn Bay 2", 4, [fv("120093")]),
        settings,
      ),
    ).toBeUndefined();
    expect(
      sharedStopMatch(
        a,
        at("b", "Mission City Stn Bay 1", 15, [fv("120092")]),
        settings,
      ),
    ).toBeUndefined();
  });

  it("matches the same operator's stop only by its stop code, within sharedStopCodeM", () => {
    const a = at("a", "Douglas & Pandora", 0, [
      {
        feed: "bc-transit-vancouver-island",
        operator: "bc-transit",
        code: "100076",
      },
    ]);
    expect(
      sharedStopMatch(
        a,
        at("b", "Douglas St at Pandora Ave", 60, [vic("100076")]),
        settings,
      ),
    ).toBe("code");
    // Another of its codes is another stop, however close.
    expect(
      sharedStopMatch(
        a,
        at("b", "Douglas St at Pandora Ave", 1, [vic("100082")]),
        settings,
      ),
    ).toBeUndefined();
    // A placeholder code far away.
    expect(
      sharedStopMatch(a, at("b", "Garage", 2000, [vic("100076")]), settings),
    ).toBeUndefined();
    // Never two stops of one feed.
    expect(
      sharedStopMatch(
        at("a", "X", 0, [vic("1")]),
        at("b", "X", 0, [vic("1")]),
        settings,
      ),
    ).toBeUndefined();
  });

  it("plans merges into the first-listed stop, never joining two stops of one feed", () => {
    const merges = sharedStopMerges(
      [
        at("old", "Carvolth Exchange @ Bay 1", 0, [tl("61709")]),
        at("new", "Carvolth Exch Bay 1", 7, [fv("120054")]),
        // Also near the TransLink stop, but the group has a Fraser Valley stop already.
        at("other", "Carvolth Exch Bay 1", 3, [fv("120055")]),
        at("far", "Somewhere else", 5000, [fv("1")]),
      ],
      settings,
    );
    expect(merges).toEqual([
      { from: "other", into: "old", match: "near", m: 3 },
    ]);
  });

  it("gives a new stop the feature of another feed's stop it's the same as", () => {
    const shared = at("st-tl", "Carvolth Exchange @ Bay 1", 0, [tl("61709")]);
    const d = reconcile({
      feed: "bc-transit-fraser-valley",
      operator: "bc-transit",
      seq: 5,
      records: {
        stops: [
          stop("120054", "Carvolth Exch Bay 1", 4, { code: "120054" }),
          stop("120055", "Carvolth Exch Bay 2", 40, { code: "120055" }),
        ],
        routes: [],
      },
      snapshot: {
        features: [
          {
            id: "st-tl",
            kind: "stop",
            name: shared.name,
            lon: shared.lon,
            lat: shared.lat,
            parentId: "ex-tl",
            status: "active",
            feedId: "translink",
          },
          {
            id: "ex-tl",
            kind: "exchange",
            name: "Carvolth Exchange",
            lon: -123,
            lat: 49,
            status: "active",
            feedId: "translink",
          },
        ],
        refs: [],
        shared: [shared],
      },
      settings,
      mint: (kind) => `${kind}-new`,
    });
    // Its refs go to the TransLink stop, whose name and position stay TransLink's.
    expect(d.insertRefs.filter((r) => r.value === "120054")).toEqual([
      expect.objectContaining({ featureId: "st-tl", scheme: "gtfs-stop" }),
      expect.objectContaining({ featureId: "st-tl", scheme: "stop" }),
    ]);
    expect(d.update.find((u) => u.id === "st-tl")).toBeUndefined();
    // Bay 2 joins the exchange its group's existing stop is in; the exchange keeps TransLink's name.
    expect(d.mint).toEqual([
      expect.objectContaining({
        kind: "stop",
        name: "Carvolth Exch Bay 2",
        parentId: "ex-tl",
      }),
    ]);
    expect(d.update.find((u) => u.id === "ex-tl")).toBeUndefined();
    expect(d.flags).toEqual([
      expect.objectContaining({ featureId: "st-tl", reason: "shared-stop" }),
    ]);
  });

  it("puts a feed's new bays in another feed's exchange of the same name, without an exchange-replaced flag", () => {
    const d = reconcile({
      feed: "bc-transit-okanagan-shuswap",
      operator: "bc-transit",
      seq: 5,
      records: {
        stops: [
          stop("140213", "Westbank Exch", 0, { code: "140213" }),
          stop("103606", "Westbank Exch", 150, { code: "103606" }),
        ],
        routes: [],
      },
      snapshot: {
        features: [
          {
            id: "ex-kelowna",
            kind: "exchange",
            name: "Westbank Exchange",
            lon: -123,
            lat: 49 + 60 * M,
            status: "active",
            feedId: "bc-transit-kelowna",
          },
        ],
        refs: [],
        shared: [],
      },
      settings,
      mint: (kind) => `${kind}-${Math.random()}`,
    });
    expect(d.mint.map((m) => [m.kind, m.parentId])).toEqual([
      ["stop", "ex-kelowna"],
      ["stop", "ex-kelowna"],
    ]);
    expect(d.update.find((u) => u.id === "ex-kelowna")).toBeUndefined();
    expect(d.flags).toEqual([]);
  });

  it("plans merges of exchanges of the same name with stops from different feeds", () => {
    const ex = (
      id: string,
      lat: number,
      feeds: string[],
      stops: number,
      name = "Westbank Exchange",
    ) => ({ id, name, lon: -123, lat: 49 + lat * M, feeds, stops });
    expect(
      sharedExchangeMerges(
        [
          ex("ex-os", 23, ["bc-transit-okanagan-shuswap"], 2),
          ex("ex-kel", 0, ["bc-transit-kelowna"], 4),
          // Another of Kelowna's: the operator's, or an admin's, to tell apart.
          ex("ex-kel2", 30, ["bc-transit-kelowna"], 1),
          ex("ex-far", 1000, ["bc-transit-vancouver-island"], 3),
          ex("ex-other", 10, ["bc-transit-victoria"], 3, "UBCO Exchange"),
          ex("ex-empty", 5, [], 0),
        ],
        settings,
      ),
    ).toEqual([{ from: "ex-os", into: "ex-kel", m: 23 }]);
  });
});

describe("twin stops (docs/DESIGN.md#twin-stops)", () => {
  // Calgary's NB Ogden Rd @ 34 Av SE: a sign for the 302 (5864) and one for the 24 (9941), 3 m apart;
  // EB Ogden Rd @ 34 Av SE (5838) is round the corner.
  const ogden = (): FeedRecords => ({
    stops: [
      stop("5864", "NB Ogden RD @ 34 AV SE", 0, { code: "5864" }),
      stop("9941", "NB Ogden RD @ 34 AV SE", 3, { code: "9941" }),
      stop("5838", "EB Ogden RD @ 34 AV SE", 12, { code: "5838" }),
    ],
    routes: [],
  });

  it("groups stops of one name within the distance, every pair of a group", () => {
    const s = (id: string, name: string, lat: number) => ({
      id,
      name,
      lon: -123,
      lat: 49 + lat * M,
    });
    // Signs every 6 m along a block: the nearest pair joins, the third is 12 m from one of them.
    expect(
      twinStopGroups(
        [
          s("a", "EB 5 AV SW @ 6 ST SW", 0),
          s("b", "EB 5 AV SW @ 6 ST SW", 6),
          s("c", "EB 5 AV SW @ 6 ST SW", 12.5),
          s("d", "eb 5 av sw @ 6 st sw", 0.5),
          s("e", "WB 5 AV SW @ 6 ST SW", 1),
        ],
        8,
      ).map((g) => g.map((x) => x.id)),
    ).toEqual([["a", "b", "d"]]);
  });

  it("mints one feature for a feed's twins, with both stops' refs", () => {
    const reg = new Registry(undefined, 8);
    const d = reg.run(1, ogden());
    expect(d.mint.map((m) => m.kind)).toEqual(["stop", "stop"]);
    const f = reg.at("gtfs-stop", "5864", 1)!;
    expect(reg.at("gtfs-stop", "9941", 1)).toBe(f);
    expect(reg.at("stop", "9941", 1)).toBe(f);
    expect(reg.at("gtfs-stop", "5838", 1)).not.toBe(f);
    // Without the setting, every stop is its own.
    expect(new Registry().run(1, ogden()).mint).toHaveLength(3);
  });

  it("carries twins on without minting, moving or flagging anything", () => {
    const reg = new Registry(undefined, 8);
    reg.run(1, ogden());
    const d = reg.run(2, ogden());
    expect(d.mint).toEqual([]);
    expect(d.update).toEqual([]);
    expect(d.insertRefs).toEqual([]);
    expect(d.merge).toEqual([]);
    expect(d.flags).toEqual([]);
  });

  it("gives a new sign its twin's feature", () => {
    const reg = new Registry(undefined, 8);
    const v1 = ogden();
    v1.stops = v1.stops.filter((s) => s.id !== "9941");
    reg.run(1, v1);
    const f = reg.at("gtfs-stop", "5864", 1)!;
    const d = reg.run(2, ogden());
    expect(d.mint).toEqual([]);
    expect(reg.at("gtfs-stop", "9941", 2)).toBe(f);
  });

  it("merges twins minted apart into the first stop's feature", () => {
    const reg = new Registry();
    reg.run(1, ogden());
    const a = reg.at("gtfs-stop", "5864", 1)!;
    const b = reg.at("gtfs-stop", "9941", 1)!;
    reg.sameNameStopsM = 8;
    const d = reg.run(2, ogden());
    expect(d.mint).toEqual([]);
    expect(d.merge).toEqual([{ from: b.id, into: a.id }]);
    expect(reg.at("gtfs-stop", "9941", 2)).toBe(a);
    expect(reg.run(3, ogden()).merge).toEqual([]);
  });

  it("never joins rail platforms of one name", () => {
    const reg = new Registry(undefined, 8);
    const d = reg.run(1, {
      stops: [
        stop("1", "Anderson Station", 0, { nonBus: true }),
        stop("2", "Anderson Station", 3, { nonBus: true }),
      ],
      routes: [],
    });
    expect(d.mint.filter((m) => m.kind === "stop")).toHaveLength(2);
  });
});
