// The committed config (config/: docs/DESIGN.md#feeds-operators-and-rail-networks): global defaults
// (config/defaults/), operators (config/operators/<id>/operator.json), feeds
// (config/feeds/<id>/feed.json, routes.json, ferries/<route>.json), rail networks
// (config/networks/<id>/network.json, operations.json, dispatch.json): one schema each,
// checked wherever a file is loaded (site, server, pipelines) and by a test over every committed file,
// so a misspelled or mistyped setting fails loudly instead of reading as undefined. Keys starting with
// "$" are comments (the files cite their sources there) and are dropped before checking, at any depth.
// Where the engine already has a type for a section, its schema is checked against that type.

import * as z from "zod";
import type { Kinematics, KinematicsConfig } from "./movement/kinematics.ts";
import type { OperationsConfig } from "./movement/build.ts";
import type { ObservedConfig } from "./rt/observed.ts";
import type { StatsConfig } from "./rt/stats.ts";
import type { CadenceConfig, PollBand, PollSchedule } from "./rt/budget.ts";
import type { PredictionConfig } from "./rt/profile.ts";
import type { CarryConfig } from "./rt/carry.ts";
import type { FrozenGpsConfig } from "./rt/stale.ts";
import type { AisMatchConfig } from "./ais/match.ts";
import type { GlideConfig } from "./ais/glide.ts";
import type { RouteKind, RouteMode } from "./plan/types.ts";
import type { FerryInfra } from "./plan/ferry-berths.ts";

/** The value without its "$" comment keys, at any depth. */
export function stripComments(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(stripComments);
  if (v && typeof v === "object")
    return Object.fromEntries(
      Object.entries(v)
        .filter(([k]) => !k.startsWith("$"))
        .map(([k, x]) => [k, stripComments(x)]),
    );
  return v;
}

const num = z.number(); // finite: zod rejects NaN and ±Infinity
const nonNeg = num.nonnegative();
const pos = num.positive();
const count = z.number().int().nonnegative();
const share = num.min(0).max(1);
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const hhmm = z.string().regex(HHMM, "expected local time as HH:MM");
const minuteOfDay = (s: string) =>
  Number(s.slice(0, 2)) * 60 + Number(s.slice(3));

// --- dispatch.json ---

// Checked against DispatchConfig where it reaches the dispatcher: importing that type from
// dispatch/sim.ts would bring its Node-only debug switches into the browser engine's typecheck.
const dispatch = z.strictObject({
  stepS: pos,
  safetyMarginM: nonNeg,
  foulingM: nonNeg,
  minHoldS: nonNeg,
  maxWaitS: pos,
  crossingBufferS: nonNeg,
  revenueFirst: z.boolean(),
});

// --- kinematics.json ---

const kinematicsShape = {
  accel: pos,
  decel: pos,
  maxSpeed: pos,
  minCruiseFraction: share,
  dwell: nonNeg,
  length: pos,
  carLength: pos.exactOptional(),
  width: pos,
  profile: z.enum(["trapezoid", "linear"]),
};

const kinematicsMode: z.ZodType<Kinematics> = z.strictObject(kinematicsShape);

/** Per-route overrides: any of a mode's settings. */
const kinematicsOverride: z.ZodType<Partial<Kinematics>> = z.strictObject(
  Object.fromEntries(
    Object.entries(kinematicsShape).map(([k, s]) => [k, s.exactOptional()]),
  ) as {
    [K in keyof typeof kinematicsShape]: z.ZodExactOptional<
      (typeof kinematicsShape)[K]
    >;
  },
);

const kinematics: z.ZodType<KinematicsConfig> = z
  .strictObject({
    modes: z.record(z.string(), kinematicsMode),
    routes: z.record(z.string(), kinematicsOverride),
    sizing: z.strictObject({
      minPixelLength: pos,
      minPixelWidth: pos,
      minScaleByZoom: z
        .array(z.tuple([nonNeg, pos]))
        .min(1)
        .refine((s) => s.every((x, i) => i === 0 || x[0] > s[i - 1]![0]), {
          message: "zooms must be ascending",
        }),
    }),
  })
  .refine((c) => c.modes["bus"] !== undefined, {
    message: "modes needs bus (the fallback for any other mode)",
    path: ["modes"],
  });

// --- operations.json ---

/** A time of day, "HH:MM", in seconds since the service day's start. */
const secondOfDay = hhmm.transform((t) => minuteOfDay(t) * 60);

const operations: z.ZodType<OperationsConfig> = z.strictObject({
  fleets: z.strictObject({ groups: z.array(z.array(z.string()).min(1)) }),
  turnback: z.strictObject({
    minLayoverS: nonNeg,
    maxLayoverS: pos,
    maxTurnbackM: pos,
    stubMaxLayoverS: pos,
    maxPullUpM: nonNeg,
    speedFactor: pos,
    unloadS: nonNeg,
    reversalS: nonNeg,
  }),
  yard: z.strictObject({
    maxDeadheadM: pos,
    pullOutLeadS: nonNeg,
    deadheadSpeedFactor: pos,
    runIntoYardM: nonNeg,
    againstTrafficPenalty: nonNeg,
  }),
  consists: z
    .strictObject({
      cars: z.number().int().positive(),
      peakCars: z.number().int().positive(),
      peaks: z.array(z.tuple([secondOfDay, secondOfDay])),
    })
    .exactOptional(),
});

// --- config/server/: server.json, recording.json ---

/** When /healthz fails a feed's trip updates for matching too few buses (apps/server/README.md#real-time-service). */
const tripUpdatesHealth = z.strictObject({
  minCoverage: share,
  minBuses: z.number().int().positive(),
  lowForS: pos,
});

const server = z.strictObject({
  port: z.number().int().min(1).max(65535),
  /** Live dispatch (apps/server/README.md#live-dispatch). */
  dispatchCheckS: pos,
  dispatchWindowDays: count,
  /** The default for every feed; feed.json → realtime.tripUpdatesHealth overrides it. */
  tripUpdatesHealth,
  /** Quick retries of polls that fail in the network or don't decode (apps/server/README.md#real-time-service). */
  pollRetry: z.strictObject({
    networkErrorS: pos,
    undecodableS: pos,
    retries: count,
  }),
  /** How long an upstream poll may take, the download included. */
  fetchTimeoutS: pos,
  /** /healthz fails when the disk holding var/ is fuller than this share. */
  diskMaxUsed: share,
});

const observed: z.ZodType<ObservedConfig> = z.strictObject({
  maxOffsetM: pos,
  maxGapS: pos,
  stopToleranceM: nonNeg,
  backtrackM: nonNeg,
});

const stats: z.ZodType<StatsConfig> = z.strictObject({
  onTimeS: z
    .tuple([num, num])
    .refine(([early, late]) => early <= late, "onTimeS is [early, late]"),
  maxPrecisionS: pos,
  minTripCoverage: share,
  bunchingShare: share,
  bands: z
    .array(
      z
        .strictObject({ id: z.string().min(1), fromS: nonNeg, toS: pos })
        .refine((b) => b.fromS < b.toS, "a band ends after it starts"),
    )
    .min(1),
});

const recording = z
  .strictObject({
    /** Raw real-time data's hour files, kept locally and in the archive. */
    retentionDays: z.number().int().positive(),
    /** Raw real-time rows in the database: the daily statistics job's window. */
    databaseRetentionDays: z.number().int().positive(),
    observed,
    stats,
    afterServiceDayH: pos,
    /** The zone of the server's own schedule: dataBuildAt and the keys of jobs that aren't per feed. */
    timezone: z.string().min(1),
    dataBuildAt: hhmm,
    initialBuildProfileMaxAgeH: pos,
  })
  .refine((r) => r.databaseRetentionDays <= r.retentionDays, {
    message: "databaseRetentionDays is at most retentionDays",
  })
  .refine((r) => r.databaseRetentionDays * 24 >= r.afterServiceDayH + 48, {
    message:
      "databaseRetentionDays must leave the daily job a day after afterServiceDayH (and a day to catch up)",
  });

// --- config/features/reconcile.json ---

const reconcile = z.strictObject({
  stopNameMatchM: pos,
  stopMovedFarM: pos,
  disappearedNearM: pos,
  stationMatchM: pos,
  exchangeReplacedM: pos,
  exchangeMatchM: pos,
  sharedStopCodeM: pos,
  sharedStopM: pos,
});

// --- config/features/osm-stops.json ---

const osmStops = z.strictObject({
  matchM: pos,
});

// --- config/cycling/cycling.json ---

const cycling = z.strictObject({
  /**
   * The OSM extracts the map covers (Geofabrik's daily .osm.pbf files), filtered one by one and
   * merged (pipelines/extract-cycling-osm.ts). The map has one area, whatever it covers.
   */
  extracts: z
    .array(
      z
        .url({ protocol: /^https$/ })
        .regex(
          /\/[a-z0-9-]+-latest\.osm\.pbf$/,
          "expected a …/<name>-latest.osm.pbf URL",
        ),
    )
    .min(1),
  classify: z.strictObject({
    calmMaxSpeedKmh: pos,
  }),
});

// --- config/feeds/<feed>/routes.json ---

const routeKinds = ["track", "shape", "bus"] as const satisfies RouteKind[];
const routeModes = [
  "skytrain",
  "light-rail",
  "ferry",
  "rail",
  "bus",
] as const satisfies RouteMode[];

/** GTFS routes are selected by name, never by route_id (which changes between feeds). */
const namePattern = z
  .string()
  .min(1)
  .refine((p) => {
    try {
      new RegExp(p);
      return true;
    } catch {
      return false;
    }
  }, "expected a regular expression");
const routeMatch = z
  .strictObject({
    route_long_name: z.string().min(1).exactOptional(),
    route_short_name: z.string().min(1).exactOptional(),
    /**
     * A regular expression the whole name must match, ignoring case, for a family of routes in one
     * entry (Calgary's school routes: "^(69[7-9]|[78]\\d\\d)$"). Allowed in `exclude` only: an
     * override must match one route.
     */
    route_long_name_pattern: namePattern.exactOptional(),
    route_short_name_pattern: namePattern.exactOptional(),
  })
  .refine(
    (m) => Object.keys(m).length > 0,
    "match needs route_long_name or route_short_name (or a _pattern)",
  );

/**
 * One route's overrides of what the plan takes from the GTFS (plan/routes.ts → `selectRoutes`):
 * every route in a feed is drawn by default, so only routes drawn differently are listed.
 */
const route = z.strictObject({
  /** The route's key, what other config (kinematics, ferries, AIS) and URLs name it by. */
  key: z.string().min(1),
  /** Several: one route drawn for every GTFS route they match (Hullo's one route per direction). */
  match: z
    .union([routeMatch, z.array(routeMatch).min(2)])
    .refine(
      (m) =>
        [m]
          .flat()
          .every(
            (x) =>
              x.route_long_name_pattern === undefined
              && x.route_short_name_pattern === undefined,
          ),
      "name patterns are for exclude only",
    ),
  label: z.string().min(1).exactOptional(),
  /** What riders know the service as, where that isn't its operator (`PlanRoute.serviceName`). */
  serviceName: z.string().min(1).exactOptional(),
  kind: z.enum(routeKinds).exactOptional(),
  mode: z.enum(routeModes).exactOptional(),
  /** Drawn in its own colour (`PlanRoute.brand`): by default rail and ferries, not buses. */
  brand: z.boolean().exactOptional(),
  color: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/, "expected #rrggbb")
    .exactOptional(),
  /** Overrides of its mode's vehicle settings (config/defaults/kinematics.json, then its operator's). */
  kinematics: kinematicsOverride.exactOptional(),
  /** Its trips' headsigns as shown, by GTFS trip_headsign, where the GTFS's aren't words (Hullo's "VAN"). */
  headsigns: z.record(z.string(), z.string().min(1)).exactOptional(),
});

const routes = z.strictObject({
  routes: z
    .array(route)
    .refine(
      (rs) => new Set(rs.map((r) => r.key)).size === rs.length,
      "route keys must be unique",
    ),
  /** Routes in the feed the plan leaves out: not drawn, not on cards, not tracked. */
  exclude: z.array(z.strictObject({ match: routeMatch })).exactOptional(),
});

// --- rt.json ---

const pollBands = z
  .array(
    z.strictObject({
      from: hhmm,
      positionsS: pos,
      tripUpdatesS: pos,
      alertsS: pos,
    }) satisfies z.ZodType<PollBand>,
  )
  .min(1)
  .refine((bs) => bs[0]?.from === "00:00", "the first band starts at 00:00")
  .refine(
    (bs) =>
      bs.every(
        (b, i) => i === 0 || minuteOfDay(bs[i - 1]!.from) < minuteOfDay(b.from),
      ),
    "bands are sorted by from, without repeats",
  );

const poll: z.ZodType<PollSchedule> = z.strictObject({
  dailyCap: z.number().int().positive(),
  weekday: pollBands,
  weekend: pollBands,
});

// Also profileHistoryDays, for the profile build (not part of prediction itself).
const prediction = z.strictObject({
  binM: pos,
  bandStartHours: z
    .array(z.number().int().min(0).max(23))
    .min(1)
    .refine(
      (hs) => hs[0] === 0 && hs.every((h, i) => i === 0 || hs[i - 1]! < h),
      "bandStartHours ascend from 0",
    ),
  maxPairS: pos,
  maxOffsetM: pos,
  stationaryM: nonNeg,
  stopZoneM: nonNeg,
  stopExcessM: nonNeg,
  baselineWindowM: pos,
  minBinMetres: nonNeg,
  minStopPasses: count,
  holdEarlyS: nonNeg,
  holdTolS: nonNeg,
  holdShare: share,
  minHoldVisits: count,
  defaultSpeedMps: pos,
  defaultDwellS: nonNeg,
  minDwellS: nonNeg,
  paceWindowS: nonNeg,
  paceWeight: share,
  paceClamp: z
    .tuple([pos, pos])
    .refine(([lo, hi]) => lo <= hi, "paceClamp is [min, max]"),
  catchUpMps: pos,
  minGlideS: nonNeg,
  maxGlideS: pos,
  snapM: pos,
  scheduleAnchorS: nonNeg,
  profileHistoryDays: z.number().int().positive(),
}) satisfies z.ZodType<PredictionConfig>;

const carryShape = z.strictObject({
  minLayoverS: nonNeg,
  maxTrips: count,
});
const carry: z.ZodType<CarryConfig> = carryShape;

const frozenGpsShape = z.strictObject({
  stopFarM: pos,
  movedM: pos,
  maxGapS: pos,
});
const frozenGps: z.ZodType<FrozenGpsConfig> = frozenGpsShape;

// How the map uses real-time data, resolved from config/defaults/rt.json and a feed's operator's
// and its own overrides (resolveRt). How often each feed is polled, and the thresholds that follow from it,
// are the feed's (feed.json → realtime).
const rt = z.strictObject({
  clientPollS: pos,
  clientPollMaxS: pos,
  clientPollSlackS: nonNeg,
  detourNearM: pos,
  frozenGps,
  maxJumpLineM: pos,
  prediction,
  carry,
});

// --- ferries/<route>.json ---

const aisMatch: z.ZodType<AisMatchConfig> = z.strictObject({
  maxOffsetM: pos,
  maxShiftS: pos,
  stationaryKn: nonNeg,
  dockRadiusM: pos,
  courseToleranceDeg: z.number().min(0).max(180),
  minTurnaroundS: nonNeg,
  maxCarryTrips: count,
  pairMinFixes: z.number().int().positive(),
});

const glide: z.ZodType<GlideConfig> = z.strictObject({
  minM: nonNeg,
  snapM: pos,
  catchUpMps: pos,
  minGlideS: nonNeg,
  maxGlideS: pos,
  maxHoldS: nonNeg,
});

const latLon = z.tuple([num.min(-90).max(90), num.min(-180).max(180)]);

const lonLat = z.tuple([num.min(-180).max(180), num.min(-90).max(90)]);

/**
 * A ferry route's berths and lanes (config/feeds/<feed>/ferries/<route>.json), used instead of its
 * GTFS shapes (packages/transit-core/src/plan/ferry-berths.ts).
 */
const ferry: z.ZodType<FerryInfra> = z
  .strictObject({
    route: z.string().min(1),
    approachM: nonNeg,
    terminals: z.record(
      z.string().min(1),
      z.strictObject({
        berths: z.record(
          z.string().min(1),
          z.strictObject({ dock: lonLat, outBearing: num.min(0).max(360) }),
        ),
      }),
    ),
    lanes: z.record(z.string().regex(/^[^>]+>[^>]+$/), z.array(lonLat).min(1)),
    defaultPair: z.string().min(1),
  })
  .refine(
    (f) => Object.values(f.terminals).every((t) => t.berths[f.defaultPair]),
    { message: "the default berth pair must be at every terminal" },
  );

/** A feed's vessels' AIS positions (feed.json → ais; packages/transit-core/DESIGN.md#seabus-ais). */
const feedAis = z.strictObject({
  /** The route (routes.json key) whose vessels these are. */
  route: z.string().min(1),
  vessels: z
    .array(
      z.strictObject({
        mmsi: z.string().regex(/^\d{9}$/, "an MMSI is 9 digits"),
        name: z.string().min(1),
      }),
    )
    .min(1),
  /** [[lat, lon], [lat, lon]]: opposite corners. */
  boundingBox: z.tuple([latLon, latLon]),
  batchS: pos,
  coverageGapS: pos,
  liveWindowS: pos,
  maxBackoffS: pos,
  match: aisMatch,
  glide,
});

// --- layers over the defaults: an operator's and a feed's overrides ---

/** Overrides of config/defaults/kinematics.json: any of a mode's settings. */
const kinematicsLayer = z.strictObject({
  modes: z.record(z.string(), kinematicsOverride),
});

/** Overrides of config/defaults/rt.json: how the map polls, prediction, carried delays, detours. */
const rtLayer = z.strictObject({
  clientPollS: pos.exactOptional(),
  clientPollMaxS: pos.exactOptional(),
  clientPollSlackS: nonNeg.exactOptional(),
  prediction: prediction.partial().exactOptional(),
  carry: carryShape.partial().exactOptional(),
  detourNearM: pos.exactOptional(),
  frozenGps: frozenGpsShape.partial().exactOptional(),
  maxJumpLineM: pos.exactOptional(),
});

// --- config/feeds/<feed>/feed.json ---

/** Ids of feeds, operators and rail networks: they name directories, URL segments and database keys. */
const slug = z
  .string()
  .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "expected a lower-case-slug");
const httpsUrl = z.url({ protocol: /^https$/ });
const API_KEY_SLOT = "{apiKey}";

/** A regular expression whose first group is the short form of an id (packages/transit-core/src/plan/display.ts). */
const shortPattern = z.string().refine((p) => {
  try {
    return new RegExp(`${p}|`).exec("")!.length > 1;
  } catch {
    return false;
  }
}, "expected a regular expression with a group");

const feedRealtime = z
  .strictObject({
    /**
     * The key's name in the environment or .secrets, when the provider needs one: it replaces
     * {apiKey} in the URLs. Keys never reach the browser, logs or errors.
     */
    apiKey: z
      .string()
      .regex(/^[A-Z][A-Z0-9_]*$/, "an environment variable name")
      .exactOptional(),
    urls: z.strictObject({
      positions: z.string().startsWith("https://"),
      tripUpdates: z.string().startsWith("https://"),
      alerts: z.string().startsWith("https://"),
    }),
    poll,
    staleGraceS: nonNeg,
    coverageSlackS: nonNeg,
    interpolateSlackS: nonNeg,
    extrapolateSlackS: nonNeg,
    /** Overrides of config/server/server.json → tripUpdatesHealth. */
    tripUpdatesHealth: tripUpdatesHealth.partial().exactOptional(),
    /**
     * How a static route_id becomes the one the real-time feeds use, where they differ: a regular
     * expression whose first group is the real-time id (Calgary's static "93-20800" is "93" in
     * trip updates and alerts). Without it, or without a match, the ids are the same.
     */
    routeId: shortPattern.exactOptional(),
  })
  .refine(
    (r) =>
      Object.values(r.urls).every(
        (u) => u.includes(API_KEY_SLOT) === (r.apiKey !== undefined),
      ),
    `every URL has ${API_KEY_SLOT} when apiKey is set, and none without it`,
  ) satisfies z.ZodType<CadenceConfig>;

const feed = z.strictObject({
  id: slug,
  /** How the site names the feed, e.g. "BC Transit (Victoria)". */
  name: z.string().min(1),
  /** Who runs the service (config/operators/<id>/operator.json). */
  operator: slug,
  /** Must match the feed's agency_timezone, and the time zone of any rail network it runs on. */
  timezone: z.string().min(1),
  /**
   * Known facts about the time zone that the runtime's tzdata must agree with: the server refuses to
   * start otherwise (checkTimezoneData in time.ts).
   */
  timezoneChecks: z.array(
    z.strictObject({
      at: z.iso.datetime(),
      utcOffsetMinutes: z.number().int(),
      reason: z.string().min(1),
    }),
  ),
  /** The dataset registry id of its schedules (packages/shared/src/datasets.ts); real time is that dataset's `realtime`. */
  dataset: z.string().min(1),
  static: z.union([
    z.strictObject({
      /** The latest GTFS feed. */
      url: httpsUrl,
      /** A dated snapshot ({date}: YYYY-MM-DD), where the provider keeps them. */
      historyUrl: z.string().includes("{date}").exactOptional(),
      /**
       * For a feed published without feed_info.txt: fetch-gtfs writes one, its dates from the
       * calendar and its version "<start>-<hash of its files>" (packages/data/src/gtfs-feed-info.ts).
       */
      feedInfo: z.literal("calendar").exactOptional(),
    }),
    z.strictObject({
      /**
       * The latest GTFS of each of several exports, merged into one feed by fetch-gtfs
       * (packages/data/src/gtfs-merge.ts): for a provider that publishes its systems one by one
       * and can't combine them (BC Transit).
       */
      merge: z.array(httpsUrl).min(2),
    }),
  ]),
  /**
   * What its routes are keyed by (packages/transit-core/DESIGN.md#routes): their name, by default,
   * or their route_id, for a feed whose systems each number their routes from 1, so names clash.
   * Feature reconciliation matches routes by the same.
   */
  routeKey: z.enum(["name", "route_id"]).exactOptional(),
  /** GTFS-realtime, polled by the server's leader only (docs/DESIGN.md#upstream-request-budget). */
  realtime: feedRealtime.exactOptional(),
  /** Its vessels' AIS positions, streamed by the server's leader (aisstream.io). */
  ais: feedAis.exactOptional(),
  /**
   * Rewrites of its stop names before a station's name is taken from them (plan/stations.ts →
   * stationName), in order: for platforms named by direction or with notes, so they group into
   * one station.
   */
  stationNames: z
    .array(
      z.strictObject({
        match: z.string().refine((p) => {
          try {
            new RegExp(p);
            return true;
          } catch {
            return false;
          }
        }, "expected a regular expression"),
        replace: z.string(),
      }),
    )
    .exactOptional(),
  /**
   * Its bus stops of the same name within this many metres are one stop (docs/DESIGN.md#twin-stops):
   * for a feed that publishes a stop per sign, where each route at a stop has its own sign and code.
   * One feature, drawn once, with every code on its card.
   */
  sameNameStopsM: z.number().positive().exactOptional(),
  /** Overrides of its operator's vehicle settings, for this system's buses (e.g. a fleet of double-deckers). */
  kinematics: kinematicsLayer.exactOptional(),
  /**
   * Overrides of its operator's settings for using its real-time data (prediction tuned on this
   * system's recordings). Not to be confused with `realtime`, where the data comes from.
   */
  rt: rtLayer.exactOptional(),
  /** How its ids are shown to riders: a regex each, whose first group is the short form; absent, the whole id. */
  display: z
    .strictObject({
      tripId: shortPattern.exactOptional(),
      feedVersion: shortPattern.exactOptional(),
    })
    .exactOptional(),
});

// --- config/operators/<id>/operator.json ---

const operator = z.strictObject({
  id: slug,
  /** How riders know it ("BC Transit"): plans record it, and sources name it. */
  name: z.string().min(1),
  kinematics: kinematicsLayer.exactOptional(),
  rt: rtLayer.exactOptional(),
});

// --- config/networks/<id>/network.json ---

const lon = num.min(-180).max(180);
const lat = num.min(-90).max(90);
/** [west, south, east, north]. */
const bounds = z
  .tuple([lon, lat, lon, lat])
  .refine(([w, s, e, n]) => w < e && s < n, "[west, south, east, north]");

/**
 * A rail network: physical track and how trains run on it (docs/DESIGN.md#feeds-operators-and-rail-networks).
 * Feeds and networks are many to many: a feed can run on several networks, and a network carry
 * several feeds' trains.
 */
const network = z.strictObject({
  id: slug,
  name: z.string().min(1),
  /** Dispatch dates are its local service days. */
  timezone: z.string().min(1),
  /** How it's signalled: what the dispatcher models (only moving block so far). */
  signalling: z.enum(["moving-block"]),
  /** Where its track is fetched from OpenStreetMap (pipelines/fetch-osm.ts). */
  bbox: bounds,
  /** How its track is tagged in OpenStreetMap (pipelines/fetch-osm.ts, import-osm.ts). */
  osm: z.strictObject({
    /**
     * Its kind of rail in OSM: the `railway=` of its track, the `route=` of its route relations, and
     * the `<kind>=yes` on its stop positions and platforms.
     */
    railway: z.enum(["subway", "light_rail"]),
    /**
     * Its lines' OSM route relations: a route key (routes.json) → a regular expression the
     * relation's name starts with, ignoring case. Track a line's relations list is coloured as it.
     */
    lines: z.record(z.string().min(1), namePattern),
  }),
  /** The feeds whose track-level routes (routes.json → kind "track") run on it. */
  feeds: z
    .array(slug)
    .min(1)
    .refine((fs) => new Set(fs).size === fs.length, "feeds are listed once"),
});

export type FeedInfo = z.output<typeof feed>;
export type OperatorInfo = z.output<typeof operator>;
export type FeedAis = z.output<typeof feedAis>;
export type FeedRealtime = z.output<typeof feedRealtime>;
export type NetworkInfo = z.output<typeof network>;

function parsed<T>(schema: z.ZodType<T>, file: string, json: unknown): T {
  const r = schema.safeParse(stripComments(json));
  if (r.success) return r.data;
  const problems = r.error.issues.map(
    (i) => `${i.path.length ? i.path.join(".") : "(top level)"}: ${i.message}`,
  );
  throw new Error(`Bad ${file}: ${problems.join("; ")}`);
}

/** An operator's operator.json, checked. */
export function parseOperator(json: unknown): OperatorInfo {
  return parsed(operator, "operator.json", json);
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** `over` laid over `base`, objects merged key by key, anything else (arrays too) replaced. */
function mergeLayers(base: unknown, over: unknown): unknown {
  if (!isPlainObject(base) || !isPlainObject(over))
    return over === undefined ? base : over;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = mergeLayers(base[k], v);
  return out;
}

/**
 * A feed's vehicle settings: config/defaults/kinematics.json, its operator's overrides per mode, its
 * own (feed.json → kinematics), and its routes' (routes.json → kinematics). The result is checked whole.
 */
export function resolveKinematics(
  defaults: unknown,
  op: OperatorInfo,
  feed: Pick<FeedInfo, "kinematics">,
  routeConfigs: readonly RouteConfig[],
): Config<"kinematics"> {
  const d = stripComments(defaults) as Record<string, unknown>;
  return parseConfig("kinematics", {
    ...d,
    modes: mergeLayers(
      mergeLayers(d["modes"], op.kinematics?.modes ?? {}),
      feed.kinematics?.modes ?? {},
    ),
    routes: Object.fromEntries(
      routeConfigs.flatMap((r) =>
        r.kinematics ? [[r.key, r.kinematics]] : [],
      ),
    ),
  });
}

/**
 * Real-time settings for a feed: config/defaults/rt.json, the feed's operator's overrides, then the
 * feed's. The result is checked whole.
 */
export function resolveRt(
  defaults: unknown,
  op: OperatorInfo,
  feed: Pick<FeedInfo, "rt">,
): Config<"rt"> {
  let merged = stripComments(defaults);
  for (const layer of [op.rt, feed.rt])
    merged = mergeLayers(merged, layer ?? {});
  return parseConfig("rt", merged);
}

/** A feed's feed.json, checked. */
export function parseFeed(json: unknown): FeedInfo {
  return parsed(feed, "feed.json", json);
}

/** A rail network's network.json, checked. */
export function parseNetwork(json: unknown): NetworkInfo {
  return parsed(network, "network.json", json);
}

/** A feed's real-time URL with its key filled in. Never log or return the result. */
export function realtimeUrl(
  rt: FeedRealtime,
  endpoint: keyof FeedRealtime["urls"],
  apiKey: string | undefined,
): string {
  const url = rt.urls[endpoint];
  if (rt.apiKey === undefined) return url;
  if (!apiKey) throw new Error(`no ${rt.apiKey}`);
  return url.replace(API_KEY_SLOT, encodeURIComponent(apiKey));
}

// --- the files ---

/** Each config file's schema, by its name without ".json". */
export const CONFIG_SCHEMAS = {
  cycling,
  dispatch,
  kinematics,
  operations,
  reconcile,
  "osm-stops": osmStops,
  recording,
  routes,
  rt,
  ferry,
  server,
} as const;

export type ConfigName = keyof typeof CONFIG_SCHEMAS;
export type Config<N extends ConfigName> = z.output<(typeof CONFIG_SCHEMAS)[N]>;
export type RouteConfig = z.output<typeof route>;
export type RouteMatch = z.output<typeof routeMatch>;

/**
 * A config file's contents (parsed JSON), without comments and checked against its schema. Throws
 * naming the file and every problem in it.
 */
export function parseConfig<N extends ConfigName>(
  name: N,
  json: unknown,
): Config<N> {
  return parsed(
    CONFIG_SCHEMAS[name] as z.ZodType<Config<N>>,
    `config ${name}.json`,
    json,
  );
}
