import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import GtfsRealtimeBindings from "gtfs-realtime-bindings";
import { notModified, RtService } from "../src/rt/service.ts";
import type { LiveResponse } from "@transitopia/transit-core/rt/live.ts";
import { health, type AppDeps } from "../src/app.ts";

const { FeedMessage } = GtfsRealtimeBindings.transit_realtime;

function emptyFeed(): Uint8Array {
  return FeedMessage.encode(
    FeedMessage.create({
      header: {
        gtfsRealtimeVersion: "2.0",
        timestamp: Math.floor(Date.now() / 1000),
      },
      entity: [],
    }),
  ).finish();
}

/** A positions feed with buses on trips. */
function positionsFeed(tripIds: string[]): Uint8Array {
  return FeedMessage.encode(
    FeedMessage.create({
      header: {
        gtfsRealtimeVersion: "2.0",
        timestamp: Math.floor(Date.now() / 1000),
      },
      entity: tripIds.map((tripId, i) => ({
        id: `v${i}`,
        vehicle: {
          trip: { tripId },
          vehicle: { id: `bus${i}` },
          position: { latitude: 49.26, longitude: -123.1 },
          timestamp: Math.floor(Date.now() / 1000),
        },
      })),
    }),
  ).finish();
}

/** A positions feed with one bus on trip t1 (route 6641) at a latitude, reporting a stop, at ts (s). */
function busAt(lat: number, stopId: string, ts: number): Uint8Array {
  return FeedMessage.encode(
    FeedMessage.create({
      header: { gtfsRealtimeVersion: "2.0", timestamp: ts },
      entity: [
        {
          id: "v0",
          vehicle: {
            trip: { tripId: "t1", routeId: "6641" },
            vehicle: { id: "bus0" },
            position: { latitude: lat, longitude: -123.1 },
            stopId,
            timestamp: ts,
          },
        },
      ],
    }),
  ).finish();
}

/** A trip-updates feed with one stop delay per trip. */
function tripUpdatesFeed(tripIds: string[]): Uint8Array {
  return FeedMessage.encode(
    FeedMessage.create({
      header: {
        gtfsRealtimeVersion: "2.0",
        timestamp: Math.floor(Date.now() / 1000),
      },
      entity: tripIds.map((tripId) => ({
        id: tripId,
        tripUpdate: {
          trip: { tripId, routeId: "6641", startDate: "20261012" },
          stopTimeUpdate: [{ stopSequence: 3, arrival: { delay: 60 } }],
        },
      })),
    }),
  ).finish();
}

const feedResponse = (body: Uint8Array) =>
  new Response(new Blob([body as Uint8Array<ArrayBuffer>]), { status: 200 });

/** TransLink's latest snapshot, once its first positions poll is in. */
const latest = (service: RtService) =>
  (service.pollers.get("translink") as unknown as { latest: unknown }).latest;

describe("RtService", () => {
  let dir: string | undefined;
  let service: RtService | undefined;

  afterEach(async () => {
    await service?.stop();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("serves many concurrent clients from one upstream poll", async () => {
    dir = await mkdtemp(join(tmpdir(), "rt-test-"));
    const upstream = vi.fn(async (url: string | URL) => {
      expect(String(url)).toMatch(/gtfsapi\.translink\.ca/);
      return new Response(new Blob([emptyFeed() as Uint8Array<ArrayBuffer>]), {
        status: 200,
      });
    });
    vi.stubGlobal("fetch", upstream);

    service = new RtService({
      historyDir: dir,
      record: false,
      log: () => {},
      apiKey: "test-key",
      dispatch: false,
    });
    await service.start();
    // Let the first positions + trip-updates + alerts polls complete.
    await vi.waitFor(() => expect(latest(service!)).not.toBeNull());
    await vi.waitFor(() => expect(upstream.mock.calls.length).toBe(3));

    const before = upstream.mock.calls.length;
    const responses = await Promise.all(
      Array.from({ length: 100 }, () =>
        service!.handle("/feeds/translink/live", new URLSearchParams()),
      ),
    );
    expect(upstream.mock.calls.length).toBe(before);
    expect(before).toBe(3);
    for (const r of responses) {
      expect(r.status).toBe(200);
      expect(r.headers["Access-Control-Allow-Origin"]).toBe("*");
      expect(r.headers["Cache-Control"]).toMatch(/^public, max-age=\d+$/);
      // The key must never appear in responses.
      expect(String(r.body)).not.toContain("test-key");
    }
  });

  it("serves a feed's live sources in one response, with pointers to immutable files", async () => {
    dir = await mkdtemp(join(tmpdir(), "rt-test-"));
    const upstream = vi.fn(async (url: string | URL) =>
      feedResponse(
        /gtfsposition/.test(String(url)) ? positionsFeed(["t1"]) : emptyFeed(),
      ),
    );
    vi.stubGlobal("fetch", upstream);
    service = new RtService({
      historyDir: dir,
      record: false,
      log: () => {},
      apiKey: "test-key",
      aisApiKey: null,
      dispatch: false,
    });
    await service.start();
    await vi.waitFor(() => expect(upstream.mock.calls.length).toBe(3));
    await vi.waitFor(() => expect(latest(service!)).not.toBeNull());

    const get = (path: string) => service!.handle(path, new URLSearchParams());
    const r = await get("/feeds/translink/live");
    expect(r.status).toBe(200);
    expect(r.headers["Access-Control-Allow-Origin"]).toBe("*");
    expect(r.headers["Cache-Control"]).toMatch(/^public, max-age=\d+$/);
    expect(String(r.body)).not.toContain("test-key");
    const body = JSON.parse(String(r.body)) as LiveResponse;
    expect(body.schema).toBe(1);
    // The next positions poll, at the latest.
    expect(body.nextAt).toBeGreaterThan(Date.now());
    expect(body.sources["vehicles"]).toMatchObject({
      kind: "vehicles",
      status: "ok",
      encoding: "rt-snapshot/1",
    });
    expect(body.sources["ais"]).toMatchObject({
      kind: "ais",
      status: "unavailable",
      data: [],
    });
    expect(Object.keys(body.sources).sort()).toEqual([
      "ais",
      "changes",
      "vehicles",
    ]);

    // Unchanged data, the same body and ETag: a revalidation is a 304.
    const again = await get("/feeds/translink/live");
    expect(again.body).toBe(r.body);
    const etag = r.headers["ETag"]!;
    expect(etag).toMatch(/^W\/"[0-9a-f]+"$/);
    expect(notModified(etag, etag)).toBe(true);
    expect(notModified(etag.replace(/"$/, '-gzip"'), etag)).toBe(true);
    expect(notModified('W/"0123"', etag)).toBe(false);
    expect(notModified(undefined, etag)).toBe(false);

    // Service changes: today's and yesterday's current versions, each at an immutable URL.
    const changes = body.sources["changes"];
    if (changes?.kind !== "changes") throw new Error("no changes section");
    expect(Object.keys(changes.versions)).toHaveLength(2);
    for (const [date, { version, path }] of Object.entries(changes.versions)) {
      expect(path).toBe(`feeds/translink/days/${date}/changes/${version}.json`);
      const file = await get(`/${path}`);
      expect(file.status).toBe(200);
      expect(file.headers["Cache-Control"]).toMatch(/immutable/);
      expect(JSON.parse(String(file.body)).date).toBe(date);
      const current = await get(`/feeds/translink/days/${date}/changes`);
      expect(current.body).toBe(file.body);
    }
    const [date] = Object.keys(changes.versions);
    expect(
      (await get(`/feeds/translink/days/${date}/changes/000000000000.json`))
        .status,
    ).toBe(404);

    // The SeaBus day file says why there are no fixes.
    const ais = await get(`/feeds/translink/days/${date}/ais`);
    expect(JSON.parse(String(ais.body))).toMatchObject({
      status: "unavailable",
      fixes: [],
    });
    expect((await get("/feeds/elsewhere/live")).status).toBe(404);
    expect((await get("/feeds/translink/nothing")).status).toBe(404);
    expect((await get("/feeds/translink/days/2026101/ais")).status).toBe(404);

    // The region forms the feed endpoints replaced are gone.
    expect((await get("/regions/test-region/live/transit")).status).toBe(404);
    expect(upstream.mock.calls.length).toBe(3);
  });

  it("sends a frozen bus's last real fix with the live snapshot (#277)", async () => {
    dir = await mkdtemp(join(tmpdir(), "rt-test-"));
    const t0 = Math.floor(Date.now() / 1000) - 600;
    // Its GPS sticks at 49.26 from the second fix while its stop runs on 4.4 km north.
    const fixes: [number, string][] = [
      [49.25, "s0"],
      [49.26, "s1"],
      [49.26, "s1"],
      [49.26, "s2"],
      [49.26, "s3"],
    ];
    let polls = 0;
    const upstream = vi.fn(async (url: string | URL) => {
      if (!/gtfsposition/.test(String(url))) return feedResponse(emptyFeed());
      const k = Math.min(polls++, fixes.length - 1);
      return feedResponse(busAt(fixes[k]![0], fixes[k]![1], t0 + k * 30));
    });
    vi.stubGlobal("fetch", upstream);
    service = new RtService({
      historyDir: dir,
      record: false,
      log: () => {},
      apiKey: "test-key",
      aisApiKey: null,
      dispatch: false,
    });
    await service.start();
    await vi.waitFor(() => expect(latest(service!)).not.toBeNull());
    const poller = service.pollers.get("translink") as unknown as {
      routeKeyById: Map<string, string>;
      stopAt: Map<string, [number, number]>;
      pollPositions(): Promise<number>;
    };
    poller.routeKeyById = new Map([["6641", "translink:099"]]);
    poller.stopAt = new Map([
      ["s1", [-123.1, 49.2601]],
      ["s2", [-123.1, 49.3]],
      ["s3", [-123.1, 49.31]],
    ]);
    const live = async () => {
      const r = await service!.handle(
        "/feeds/translink/live",
        new URLSearchParams(),
      );
      const body = JSON.parse(String(r.body)) as LiveResponse;
      const v = body.sources["vehicles"];
      return v?.kind === "vehicles" ? v.data : null;
    };
    while (polls < 3) await poller.pollPositions();
    // Standing, as far as anyone can tell yet.
    expect((await live())?.f).toBeUndefined();
    await poller.pollPositions();
    // Given away: its last real fix is the run's first.
    const frozen = (await live())?.f;
    expect(frozen?.map((r) => [r[0], r[4], r[7], r[9]])).toEqual([
      ["bus0", 49.26, (t0 + 30) * 1000, "s1"],
    ]);
    await poller.pollPositions();
    expect((await live())?.f).toEqual(frozen);
  });

  it("keeps one pending timer per feed however long it polls", async () => {
    dir = await mkdtemp(join(tmpdir(), "rt-test-"));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const upstream = vi.fn(async () => feedResponse(emptyFeed()));
      vi.stubGlobal("fetch", upstream);
      service = new RtService({
        historyDir: dir,
        record: false,
        log: () => {},
        apiKey: "test-key",
        dispatch: false,
      });
      await service.start();
      // An hour of polling, a minute at a time: every feed polls again and again at any time of day.
      // Each poll awaits real file I/O before it schedules the next, which can take many event-loop
      // turns under load, so wait for the polls under way (private) before moving the clock on.
      const poller = service.pollers.get("translink")!;
      for (let m = 0; m < 60; m++) {
        await vi.advanceTimersByTimeAsync(60_000);
        await Promise.allSettled(poller["inFlight"]);
      }
      expect(upstream.mock.calls.length).toBeGreaterThan(9);
      // Private: the handles the service holds (it once kept every poll's, forever).
      expect(Object.keys(poller["timers"])).toHaveLength(3);
    } finally {
      vi.useRealTimers();
      // Including the last poll's writes, before the directory goes.
      await service?.stop();
    }
  });

  it("retries a poll that failed to connect soon, and names the cause", async () => {
    dir = await mkdtemp(join(tmpdir(), "rt-test-"));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      // Undici's connect timeout, as data.calgary.ca's dropped SYNs cause it.
      const connectTimeout = Object.assign(
        new Error(
          "Connect Timeout Error (attempted address: example.org:443, timeout: 10000ms)",
        ),
        { name: "ConnectTimeoutError", code: "UND_ERR_CONNECT_TIMEOUT" },
      );
      const tripUpdateCalls: number[] = [];
      let failures = 2;
      const upstream = vi.fn(async (url: string | URL) => {
        if (!/gtfsrealtime/.test(String(url))) return feedResponse(emptyFeed());
        tripUpdateCalls.push(Date.now());
        if (failures-- > 0)
          throw new TypeError("fetch failed", { cause: connectTimeout });
        return feedResponse(tripUpdatesFeed(["t1"]));
      });
      vi.stubGlobal("fetch", upstream);
      const logs: string[] = [];
      service = new RtService({
        historyDir: dir,
        record: false,
        log: (m) => logs.push(m),
        apiKey: "test-key",
        dispatch: false,
      });
      await service.start();
      const poller = service.pollers.get("translink")!;
      const endpoints = () =>
        poller["endpoints"] as Record<
          string,
          { lastOkAt?: number; lastError?: string }
        >;
      for (let s = 0; s < 30; s++) {
        await vi.advanceTimersByTimeAsync(1000);
        await Promise.allSettled(poller["inFlight"]);
      }
      // Quick retries (config/server/server.json → pollRetry), the second succeeding.
      expect(tripUpdateCalls).toHaveLength(3);
      expect(tripUpdateCalls[2]! - tripUpdateCalls[0]!).toBeLessThan(15_000);
      expect(endpoints().tripUpdates?.lastOkAt).toBe(tripUpdateCalls[2]);
      expect(endpoints().tripUpdates?.lastError).toBeUndefined();
      expect(logs.join("\n")).toContain(
        "fetch failed (UND_ERR_CONNECT_TIMEOUT: Connect Timeout Error",
      );
      expect(logs.join("\n")).not.toContain("test-key");
    } finally {
      vi.useRealTimers();
      await service?.stop();
    }
  });

  it("backs off once quick retries run out", async () => {
    dir = await mkdtemp(join(tmpdir(), "rt-test-"));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const tripUpdateCalls: number[] = [];
      const upstream = vi.fn(async (url: string | URL) => {
        if (!/gtfsrealtime/.test(String(url))) return feedResponse(emptyFeed());
        tripUpdateCalls.push(Date.now());
        throw new TypeError("fetch failed");
      });
      vi.stubGlobal("fetch", upstream);
      service = new RtService({
        historyDir: dir,
        record: false,
        log: () => {},
        apiKey: "test-key",
        dispatch: false,
      });
      await service.start();
      const poller = service.pollers.get("translink")!;
      for (let s = 0; s < 60; s++) {
        await vi.advanceTimersByTimeAsync(1000);
        await Promise.allSettled(poller["inFlight"]);
      }
      // The first poll and three quick retries, then no more for at least the normal interval.
      expect(tripUpdateCalls).toHaveLength(4);
    } finally {
      vi.useRealTimers();
      await service?.stop();
    }
  });

  it("retries a file cut short after its next version is up", async () => {
    dir = await mkdtemp(join(tmpdir(), "rt-test-"));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      // Cut at a 4 KiB boundary inside a message, as Calgary's are.
      const whole = tripUpdatesFeed(
        Array.from({ length: 400 }, (_, i) => `t${i}`),
      );
      const cut = whole.subarray(0, 4096);
      const tripUpdateCalls: number[] = [];
      const upstream = vi.fn(async (url: string | URL) => {
        if (!/gtfsrealtime/.test(String(url))) return feedResponse(emptyFeed());
        tripUpdateCalls.push(Date.now());
        return feedResponse(tripUpdateCalls.length < 3 ? cut : whole);
      });
      vi.stubGlobal("fetch", upstream);
      const logs: string[] = [];
      service = new RtService({
        historyDir: dir,
        record: false,
        log: (m) => logs.push(m),
        apiKey: "test-key",
        dispatch: false,
      });
      await service.start();
      const poller = service.pollers.get("translink")!;
      for (let s = 0; s < 60; s++) {
        await vi.advanceTimersByTimeAsync(1000);
        await Promise.allSettled(poller["inFlight"]);
      }
      expect(tripUpdateCalls).toHaveLength(3);
      expect(tripUpdateCalls[1]! - tripUpdateCalls[0]!).toBe(15_000);
      expect(tripUpdateCalls[2]! - tripUpdateCalls[1]!).toBe(15_000);
      const endpoints = poller["endpoints"] as Record<
        string,
        { lastOkAt?: number }
      >;
      expect(endpoints.tripUpdates?.lastOkAt).toBe(tripUpdateCalls[2]);
      expect(logs.join("\n")).toContain("4096 bytes that don't decode");
    } finally {
      vi.useRealTimers();
      await service?.stop();
    }
  });

  it("reports no key without calling upstream", async () => {
    dir = await mkdtemp(join(tmpdir(), "rt-test-"));
    const upstream = vi.fn();
    vi.stubGlobal("fetch", upstream);
    service = new RtService({
      historyDir: dir,
      record: false,
      log: () => {},
      apiKey: null,
      dispatch: false,
    });
    await service.start();
    const r = await service.handle(
      "/feeds/translink/live",
      new URLSearchParams(),
    );
    const body = JSON.parse(String(r.body)) as LiveResponse;
    expect(body.sources["vehicles"]).toMatchObject({
      status: "unavailable",
      data: null,
      error: expect.stringMatching(/API key/),
    });
    expect(upstream).not.toHaveBeenCalled();
    // Live dispatch is off here: its endpoints say so.
    for (const path of [
      "/networks/skytrain/dispatch",
      "/networks/skytrain/live/dispatch",
    ])
      expect((await service.handle(path, new URLSearchParams())).status).toBe(
        404,
      );
    // The feed endpoints need a feed that has real time.
    const coverage = (q: Record<string, string>) =>
      service!.handle("/rt/coverage", new URLSearchParams(q));
    expect((await coverage({})).status).toBe(400);
    expect((await coverage({ feed: "nope" })).status).toBe(404);
    expect((await coverage({ feed: "translink" })).status).toBe(200);
    // The endpoints the live endpoint replaced are gone.
    for (const old of ["/rt/live", "/rt/ais/fixes", "/rt/changes"])
      expect((await service.handle(old, new URLSearchParams())).status).toBe(
        404,
      );
  });

  it("keeps a trip-updates failure visible after positions succeed, and fails health", async () => {
    dir = await mkdtemp(join(tmpdir(), "rt-test-"));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL) =>
        /gtfsrealtime/.test(String(url)) ?
          new Response("upstream broke", { status: 500 })
        : feedResponse(
            /gtfsposition/.test(String(url)) ?
              positionsFeed(["t1", "t2"])
            : emptyFeed(),
          ),
      ),
    );
    service = new RtService({
      historyDir: dir,
      record: false,
      log: () => {},
      apiKey: "test-key",
      dispatch: false,
    });
    await service.start();
    const status = async () =>
      JSON.parse(
        String(
          (await service!.handle("/rt/status", new URLSearchParams())).body,
        ),
      );
    await vi.waitFor(async () =>
      expect(
        (await status()).providers.translink.feeds.tripUpdates.lastError,
      ).toMatch(/500/),
    );
    await vi.waitFor(async () =>
      expect(
        (await status()).providers.translink.feeds.positions.lastOkAgeS,
      ).not.toBeNull(),
    );
    expect(
      (await status()).providers.translink.feeds.tripUpdates.lastError,
    ).toMatch(/500/);
    // Within the limit of polling starting, the error shows but doesn't fail yet (a retry may succeed).
    const early = await health({ service } as unknown as AppDeps);
    expect(early.checks["translink/tripUpdates"]?.ok).toBe(true);
    expect(early.checks["translink/tripUpdates"]?.detail).toMatch(
      /last error: .*500/,
    );
    // Three hours later (beyond 3 × any trip-updates interval) with still no success, it fails.
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 3 * 3_600_000);
    const h = await health({ service } as unknown as AppDeps);
    expect(h.ok).toBe(false);
    expect(h.checks["translink/tripUpdates"]?.ok).toBe(false);
    expect(h.checks["translink/tripUpdates"]?.detail).toMatch(
      /no successful poll since polling started \d+ s ago .*; last error/,
    );
  });

  it("fails health when trip updates succeed but give no delays for the buses for a while", async () => {
    dir = await mkdtemp(join(tmpdir(), "rt-test-"));
    // Two buses first (too few to judge, as at the ends of service), then twelve.
    let trips = ["t1", "t2"];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL) =>
        feedResponse(
          /gtfsposition/.test(String(url)) ? positionsFeed(trips) : emptyFeed(),
        ),
      ),
    );
    service = new RtService({
      historyDir: dir,
      record: false,
      log: () => {},
      apiKey: "test-key",
      dispatch: false,
    });
    await service.start();
    // Positions polled again once trip updates have been read (the first may come back before them).
    await vi.waitFor(async () => {
      const st = JSON.parse(
        String(
          (await service!.handle("/rt/status", new URLSearchParams())).body,
        ),
      );
      expect(
        st.providers.translink.feeds.tripUpdates.lastOkAgeS,
      ).not.toBeNull();
    });
    const poller = service.pollers.get("translink") as unknown as {
      pollPositions(): Promise<void>;
    };
    await poller.pollPositions();
    const tu = async () =>
      (await health({ service } as unknown as AppDeps)).checks[
        "translink/tripUpdates"
      ];
    expect(await tu()).toMatchObject({
      ok: true,
      detail: expect.stringMatching(/0 % of 2 vehicles have a delay$/),
    });
    trips = Array.from({ length: 12 }, (_, i) => `t${i}`);
    await poller.pollPositions();
    expect(await tu()).toMatchObject({
      ok: true,
      detail: expect.stringMatching(
        /0 % of 12 vehicles have a delay \(below 20 % for 0 s, limit \d+ s\)/,
      ),
    });
    // Still none once the limit has passed (config/server/server.json → tripUpdatesHealth.lowForS).
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 3_600_000);
    await poller.pollPositions();
    expect(await tu()).toMatchObject({
      ok: false,
      detail: expect.stringMatching(/below 20 % for 3600 s/),
    });
  });

  it("summarises each trip-updates poll against the buses, and logs when few match", async () => {
    dir = await mkdtemp(join(tmpdir(), "rt-test-"));
    // Enough buses to judge (config/server/server.json → tripUpdatesHealth.minBuses).
    const trips = Array.from({ length: 10 }, (_, i) => `b${i + 1}`);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL) =>
        feedResponse(
          /gtfsposition/.test(String(url)) ? positionsFeed(trips)
          : /gtfsrealtime/.test(String(url)) ? tripUpdatesFeed(["t9"])
          : emptyFeed(),
        ),
      ),
    );
    const logs: string[] = [];
    service = new RtService({
      historyDir: dir,
      record: false,
      log: (m: string) => logs.push(m),
      apiKey: "test-key",
      dispatch: false,
    });
    await service.start();
    await vi.waitFor(() => expect(latest(service!)).not.toBeNull());
    // The first trip-updates poll may have come before any positions: poll again now.
    const internals = service.pollers.get("translink") as unknown as {
      pollTripUpdates(): Promise<number>;
    };
    expect(await internals.pollTripUpdates()).toBeGreaterThan(0);
    const { tripFeed } = JSON.parse(
      String((await service.handle("/rt/status", new URLSearchParams())).body),
    ).providers.translink;
    expect(tripFeed).toMatchObject({
      trips: 1,
      withStopDelays: 1,
      matched: 0,
      busesOnTrips: 10,
      busesMatched: 0,
      unmatchedTrips: [
        { tripId: "t9", routeId: "6641", startDate: "20261012" },
      ],
      unmatchedBuses: expect.arrayContaining([{ tripId: "b1" }]),
    });
    expect(logs.join("\n")).toMatch(
      /trip updates match few buses: 0 of 10 .*Unmatched feed trips: t9 \(route 6641\)/,
    );
  });
});
