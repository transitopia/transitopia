import { describe, expect, it } from "vitest";
import {
  departureFrequency,
  departuresAt,
  groupDepartures,
  placeName,
  sharedRuns,
  sharedStretches,
  stopsOf,
} from "../src/schedule/departures.ts";
import {
  preparePlan,
  type ScheduleCorrections,
} from "../src/schedule/engine.ts";
import type { PlanTrip, ServicePlan } from "../src/plan/types.ts";
import { stationsAndHubs } from "../src/schedule/shared-segment.ts";
import type { KinematicsConfig } from "../src/movement/kinematics.ts";
import { serviceDayStart, serviceDate } from "../src/time.ts";
import {
  DAY_HOURS,
  dayTypes,
  hourlyFrequency,
  routeFrequency,
} from "../src/schedule/frequency.ts";

const kin: KinematicsConfig = {
  modes: {
    bus: {
      accel: 1,
      decel: 1,
      maxSpeed: 15,
      minCruiseFraction: 0,
      dwell: 0,
      length: 12,
      width: 2.6,
      profile: "linear",
    },
  },
  routes: {},
  sizing: { minPixelLength: 14, minPixelWidth: 6, minScaleByZoom: [[0, 1]] },
};

// Two bus routes along one street: both serve S0 → S1 → S2 → S3, then A goes to S4a and B to S4b.
// A runs every 10 min from 08:00, B every 15 min; each hop takes 2 min.
const DATE = serviceDate("20260926"); // a Saturday
const H8 = 8 * 3600;
const stop = (id: string, name: string, lon: number) => ({
  id,
  name,
  lon,
  lat: 49.28,
});
const trips = (
  prefix: string,
  pattern: number,
  headsign: string,
  every: number,
  n: number,
): PlanTrip[] =>
  Array.from({ length: n }, (_, i) => ({
    id: `${prefix}${i}`,
    pattern,
    service: "sa",
    headsign,
    start: H8 + i * every * 60,
    arr: [0, 120, 240, 360, 480],
  }));
const plan: ServicePlan = {
  schema: 1,
  feed: "translink",
  feedVersion: "test",
  feedStart: serviceDate("20260901"),
  feedEnd: serviceDate("20261231"),
  timezone: "America/Vancouver",
  builtAt: "",
  routes: (["A", "B"] as const).map((key) => ({
    key,
    label: key,
    kind: "bus" as const,
    mode: "bus" as const,
    brand: false,
    color: "#000",
    textColor: "#fff",
    feed: "translink",
    gtfsRouteId: key,
  })),
  stops: [
    stop("S0", "Eastbound Main St @ 1st Ave", -123.1),
    stop("S1", "Eastbound Main St @ 2nd Ave", -123.099),
    stop("S2", "Eastbound Main St @ 3rd Ave", -123.098),
    stop("S3", "Eastbound Main St @ Renfrew St", -123.097),
    stop("S4a", "Eastbound Main St @ 5th Ave", -123.096),
    stop("S4b", "Northbound Renfrew St @ 1st Ave", -123.096),
  ],
  stations: [],
  hubs: [],
  shapes: {
    a: [
      [-123.1, 49.28],
      [-123.096, 49.28],
    ],
  },
  patterns: [
    {
      id: 0,
      route: "A",
      direction: 0,
      shape: "a",
      stops: [0, 1, 2, 3, 4],
      dist: [0, 70, 140, 210, 280],
    },
    {
      id: 1,
      route: "B",
      direction: 0,
      shape: "a",
      stops: [0, 1, 2, 3, 5],
      dist: [0, 70, 140, 210, 280],
    },
  ],
  trips: [
    ...trips("a", 0, "To 5th Ave", 10, 12),
    ...trips("b", 1, "To Renfrew", 15, 8),
  ],
  calendar: {
    calendar: [
      {
        serviceId: "sa",
        days: [false, false, false, false, false, true, false],
        start: serviceDate("20260901"),
        end: serviceDate("20261231"),
      },
    ],
    exceptions: [],
  },
};
const pp = preparePlan(plan, kin);
const day = serviceDayStart(DATE, plan.timezone);
const at = (sec: number) => day + sec * 1000;

describe("departuresAt", () => {
  it("lists every trip's departure from the stop in the window, soonest first", () => {
    const deps = departuresAt(pp, new Set(["S1"]), at(H8), at(H8 + 3600), [
      DATE,
    ]);
    // A at 08:02, 08:12, … 08:52 (6); B at 08:02, 08:17, 08:32, 08:47 (4).
    expect(deps.filter((d) => d.routeKey === "A")).toHaveLength(6);
    expect(deps.filter((d) => d.routeKey === "B")).toHaveLength(4);
    expect(deps.map((d) => d.t)).toEqual(
      deps.map((d) => d.t).sort((a, b) => a - b),
    );
    expect(deps[0]!.t).toBe(at(H8 + 120));
    expect(deps.every((d) => d.source === "schedule" && !d.cancelled)).toBe(
      true,
    );
  });

  it("doesn't count a trip ending at the stop as a departure", () => {
    expect(
      departuresAt(pp, new Set(["S4a"]), at(H8), at(H8 + 7200), [DATE]),
    ).toEqual([]);
  });

  it("finds nothing on a day without service", () => {
    expect(
      departuresAt(pp, new Set(["S1"]), at(H8), at(H8 + 3600), [
        serviceDate("20260928"),
      ]),
    ).toEqual([]);
  });

  it("shifts trips by real-time corrections and marks cancellations", () => {
    const fix: ScheduleCorrections = {
      trips: new Map([
        [
          "a0",
          {
            anchors: [{ sched: H8, shift: 180 }],
            observed: [],
            estimate: "rt delay",
          },
        ],
      ]),
      cancelled: new Set(["b1"]),
      consists: new Map(),
    };
    const deps = departuresAt(
      pp,
      new Set(["S1"]),
      at(H8),
      at(H8 + 3600),
      [DATE],
      () => fix,
    );
    const a0 = deps.find((d) => d.tripId === "a0")!;
    expect(a0.t - a0.sched).toBe(180_000);
    expect(a0.source).toBe("predicted");
    expect(deps.find((d) => d.tripId === "b1")!.cancelled).toBe(true);
  });
});

describe("grouping, frequency and shared stretches", () => {
  // Two hours, as cards look ahead: the hour's worst wait runs to the next departure after it.
  const deps = departuresAt(pp, new Set(["S1"]), at(H8), at(H8 + 7200), [DATE]);
  const groups = groupDepartures(deps);

  it("groups by route and destination, soonest group first", () => {
    expect(groups.map((g) => `${g.routeKey} ${g.headsign}`)).toEqual([
      "A To 5th Ave",
      "B To Renfrew",
    ]);
  });

  it("says how often each group leaves in the next hour", () => {
    // From S1 at 08:02, 08:12, …: up to 10 min, the last gap to 09:02 included.
    expect(departureFrequency(groups[0]!.departures, at(H8))).toEqual({
      wait: 10,
      averageWait: 5,
      departures: 6,
    });
    expect(departureFrequency(groups[1]!.departures, at(H8))?.wait).toBe(15);
    expect(
      departureFrequency(groups[1]!.departures, at(H8 + 7200)),
    ).toBeUndefined();
  });

  it("finds the stretch both routes share, up to where they split", () => {
    const shared = sharedStretches(plan, groups, stationsAndHubs(plan));
    expect(shared).toHaveLength(1);
    expect(shared[0]!.groups).toHaveLength(2);
    expect(placeName(plan, shared[0]!.toStopId)).toBe("Renfrew St");
    // Ten departures an hour, but A's and B's coincide at :02 and :32: up to 10 min apart.
    expect(departureFrequency(shared[0]!.departures, at(H8))).toEqual({
      wait: 10,
      // Uneven: longer than half of every 6.
      averageWait: expect.closeTo(250 / 60, 5),
      departures: 10,
    });
  });

  it("runs on to an exchange the routes end at from different bays", () => {
    // S4a and S4b as two bays of one exchange (Mission Rec Exchange's Bays B and C).
    const withHub: ServicePlan = {
      ...plan,
      hubs: [
        {
          id: "x",
          name: "Exchange",
          lon: -123.096,
          lat: 49.28,
          bays: ["S4a", "S4b"],
          routes: ["A", "B"],
        },
      ],
    };
    const [s] = sharedStretches(withHub, groups, stationsAndHubs(withHub));
    expect(s?.toStopId).toBe("S4a");
  });
});

describe("shared stretches of short-turns", () => {
  // A route to UBCO, and a short-turn of it ending one stop on (the 97 at Westside Rd).
  const shortTurn = (gapM: number) => {
    const stops = ["here", "queensway", "richter"].map((id) => ({
      id,
      name: id,
      lon: 0,
      lat: 0,
    }));
    const base = { route: "97", direction: 0, shape: "s" };
    const plan = {
      stops,
      stations: [],
      hubs: [],
      patterns: [
        { ...base, id: 0, stops: [0, 1, 2], dist: [0, gapM, gapM + 900] },
        { ...base, id: 1, stops: [0, 1], dist: [0, gapM] },
      ],
    } as unknown as ServicePlan;
    const dep = (pattern: number, headsign: string, t: number) => ({
      tripId: `${headsign}${t}`,
      routeKey: "97",
      headsign,
      stopId: "here",
      pattern,
      index: 0,
      serviceDate: DATE,
      t,
      sched: t,
      source: "schedule" as const,
      cancelled: false,
    });
    return sharedStretches(
      plan,
      groupDepartures([
        dep(0, "UBCO", at(H8)),
        dep(1, "Downtown", at(H8 + 300)),
      ]),
      stationsAndHubs(plan),
    );
  };

  it("shares a single stop that's far enough on", () => {
    const [s] = shortTurn(4800);
    expect(s?.groups.map((g) => g.headsign)).toEqual(["UBCO", "Downtown"]);
    expect(s?.toStopId).toBe("queensway");
  });

  it("doesn't share a single stop just around the corner", () => {
    expect(shortTurn(300)).toEqual([]);
  });
});

describe("sharedRuns", () => {
  const onward = (...keys: string[]) =>
    keys.map((key, i) => ({ stop: i, key, m: (i + 1) * 300 }));

  it("tries the services that carry on together when one turns off at the next stop", () => {
    // All three to b; the third turns off there (300 m), the other two run on to d.
    expect(
      sharedRuns([
        onward("b", "c", "d"),
        onward("b", "c", "d", "e"),
        onward("b", "x"),
      ]),
    ).toEqual([{ members: [0, 1], stops: 3 }]);
  });

  it("keeps a run all of them share as one, without splitting it", () => {
    expect(
      sharedRuns([
        onward("b", "c", "d"),
        onward("b", "c", "x"),
        onward("b", "c"),
      ]),
    ).toEqual([{ members: [0, 1, 2], stops: 2 }]);
  });

  describe("nested, given routes", () => {
    // Four routes to d, where two go on to f and two to h.
    const four = [
      onward("b", "c", "d", "e", "f"),
      onward("b", "c", "d", "g", "h"),
      onward("b", "c", "d", "e", "f", "y"),
      onward("b", "c", "d", "g", "h", "z"),
    ];

    it("lists the routes that carry on together past the split, within its run", () => {
      expect(sharedRuns(four, ["1", "2", "3", "4"])).toEqual([
        { members: [0, 1, 2, 3], stops: 3 },
        { members: [0, 2], stops: 5, within: 0 },
        { members: [1, 3], stops: 5, within: 0 },
      ]);
    });

    it("leaves them out without routes, for the corridors", () => {
      expect(sharedRuns(four)).toEqual([{ members: [0, 1, 2, 3], stops: 3 }]);
    });

    it("leaves out one route's own variants", () => {
      expect(sharedRuns(four, ["1", "2", "1", "2"])).toEqual([
        { members: [0, 1, 2, 3], stops: 3 },
      ]);
    });

    it("counts a nested run's length from the split", () => {
      // On together for one stop (300 m) past d: not a choice of its own.
      expect(
        sharedRuns(
          [
            onward("b", "c", "d", "e"),
            onward("b", "c", "d", "e", "x"),
            onward("b", "c", "d", "g"),
          ],
          ["1", "2", "3"],
        ),
      ).toEqual([{ members: [0, 1, 2], stops: 3 }]);
    });
  });
});

describe("groupDepartures order", () => {
  const dep = (
    routeKey: string,
    t: number,
    platform?: string,
    headsign = routeKey,
  ) => ({
    tripId: `${routeKey}${headsign}${t}`,
    routeKey,
    headsign,
    stopId: "S",
    platform,
    pattern: 0,
    index: 0,
    serviceDate: DATE,
    t,
    sched: t,
    source: "schedule" as const,
    cancelled: false,
  });
  const order = (deps: ReturnType<typeof dep>[]) =>
    groupDepartures(deps).map((g) => `${g.routeKey}${g.headsign}`);

  it("orders by platform or bay number, then route, then soonest", () => {
    // Already soonest first, as departuresAt returns them.
    expect(
      order([
        dep("P3", 1, "3"),
        dep("P10", 2, "10"),
        dep("B", 3, "1"),
        dep("A", 4, "1", "late"),
        dep("A", 5, "1", "early"),
        dep("P2", 6, "2"),
      ]),
    ).toEqual(["Alate", "Aearly", "BB", "P2P2", "P3P3", "P10P10"]);
  });

  it("puts groups without a platform last, by route number", () => {
    expect(
      order([
        dep("R5", 1),
        dep("240", 2),
        dep("B", 3, "5"),
        dep("19", 4),
        dep("N24", 5),
      ]),
    ).toEqual(["BB", "1919", "240240", "N24N24", "R5R5"]);
  });
});

describe("stopsOf", () => {
  it("includes a station's platforms", () => {
    const withStation: ServicePlan = {
      ...plan,
      stops: [
        ...plan.stops,
        {
          id: "P1",
          name: "Main Station @ Platform 1",
          lon: 0,
          lat: 0,
          parent: "ST",
          platform: "1",
        },
      ],
    };
    expect([...stopsOf(withStation, "ST")]).toEqual(["ST", "P1"]);
  });

  it("includes platforms without a parent that the plan groups into the station", () => {
    // Calgary's 39 Avenue: the station is named after its NB platform, and lists both.
    const stop = (id: string, name: string) => ({ id, name, lon: 0, lat: 0 });
    const calgary: ServicePlan = {
      ...plan,
      stops: [
        ...plan.stops,
        stop("6805", "NB 39 Avenue CTrain Station"),
        stop("8558", "SB 39 Avenue CTrain Station"),
      ],
      stations: [
        ...plan.stations,
        {
          id: "6805",
          name: "39 Avenue",
          lon: 0,
          lat: 0,
          routes: ["red-line"],
          stops: ["6805", "8558"],
        },
      ],
    };
    expect([...stopsOf(calgary, "6805")].sort()).toEqual(["6805", "8558"]);
  });
});

describe("route frequency", () => {
  it("counts an hour's waits and departures, per route", () => {
    expect(routeFrequency(pp, "A", DATE, H8, 3600)).toEqual({
      wait: 10,
      averageWait: 5,
      departures: 6,
    });
    expect(routeFrequency(pp, "B", DATE, H8, 3600)?.departures).toBe(4);
    expect(routeFrequency(pp, "A", DATE, H8 - 3600, 3600)).toBeUndefined();
  });

  it("fills the day strip hour by hour", () => {
    const hours = hourlyFrequency(pp, "A", DATE);
    expect(hours).toHaveLength(DAY_HOURS.length);
    expect(hours[DAY_HOURS.indexOf(8)]?.wait).toBe(10);
    // The last trip leaves at 09:50 and nothing follows: only the gaps before it count.
    expect(hours[DAY_HOURS.indexOf(9)]?.wait).toBe(10);
    expect(hours[DAY_HOURS.indexOf(10)]).toBeUndefined();
  });

  it("lists the feed's kinds of day from a date, that date's first", () => {
    // Only Saturdays have service in the fixture.
    expect(dayTypes(pp, serviceDate("20260924"))).toEqual([
      { date: DATE, services: ["sa"] },
    ]);
  });
});
