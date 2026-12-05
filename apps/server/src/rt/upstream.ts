// Fetch and decode a feed's GTFS-realtime (config/feeds/<feed>/feed.json → realtime.urls), reduced to the
// fields we use. The URLs may carry an API key: they never appear in errors or logs.

import GtfsRealtimeBindings from "gtfs-realtime-bindings";
import { alertText } from "@transitopia/transit-core/rt/alert-html.ts";
import {
  realtimeUrl,
  type FeedRealtime,
} from "@transitopia/transit-core/config.ts";
import {
  addDays,
  isServiceDate,
  serviceDayStart,
  type ServiceDate,
} from "@transitopia/transit-core/time.ts";
import type { TripStopTimes } from "@transitopia/data/gtfs-day.ts";

/** Where and how to fetch a feed's real-time data. */
export interface Upstream {
  /** For errors: the feed's name ("TransLink"). */
  name: string;
  rt: FeedRealtime;
  apiKey: string | undefined;
}

export interface DecodedPosition {
  vehicleId: string;
  label?: string;
  tripId?: string;
  routeId?: string;
  lat: number;
  lon: number;
  bearing?: number;
  ts?: number; // epoch ms
  stopSeq?: number;
  stopId?: string;
  status?: number;
}

export interface DecodedPositions {
  headerTs: number;
  positions: DecodedPosition[];
  /** Response size (bytes). */
  bytes: number;
}

/** tripId → per-stop-sequence delays (seconds), plus a trip-level fallback. */
export type TripDelays = Map<
  string,
  { bySeq: [number, number][]; trip?: number | undefined }
>;

/**
 * tripId → predicted times (epoch s) of stops sent with a time but no delay, by stop sequence: what
 * `delaysFromTimes` turns into delays.
 */
export type TripTimes = Map<
  string,
  { startDate?: string | undefined; bySeq: [number, number][] }
>;

/** A trip in the trip-updates feed, as sent. */
export interface TripRef {
  tripId: string;
  routeId?: string;
  /** Service date, YYYYMMDD. */
  startDate?: string;
  /** Stop time updates with a stop sequence and a delay (what delays are read from). */
  stopDelays: number;
}

/** A trip TransLink reports as cancelled, or running with stops skipped. */
export interface TripChange {
  tripId: string;
  routeId?: string;
  /** Service date, YYYYMMDD. */
  startDate?: string;
  cancelled: boolean;
  skippedStopIds: string[];
}

// GTFS-RT enums (decoded as numbers).
const TRIP_CANCELED = 3;
const STOP_SKIPPED = 1;

type FeedObject = {
  header?: { timestamp?: number };
  entity?: {
    vehicle?: {
      trip?: { tripId?: string; routeId?: string };
      vehicle?: { id?: string; label?: string };
      position?: { latitude?: number; longitude?: number; bearing?: number };
      timestamp?: number;
      currentStopSequence?: number;
      stopId?: string;
      currentStatus?: number;
    };
    tripUpdate?: {
      trip?: {
        tripId?: string;
        routeId?: string;
        startDate?: string;
        scheduleRelationship?: number;
      };
      delay?: number;
      stopTimeUpdate?: {
        stopSequence?: number;
        stopId?: string;
        scheduleRelationship?: number;
        arrival?: { delay?: number; time?: number };
        departure?: { delay?: number; time?: number };
      }[];
    };
    id?: string;
    alert?: {
      activePeriod?: { start?: number; end?: number }[];
      informedEntity?: {
        routeId?: string;
        stopId?: string;
        directionId?: number;
        trip?: { tripId?: string };
      }[];
      cause?: number;
      effect?: number;
      headerText?: { translation?: { text?: string; language?: string }[] };
      descriptionText?: {
        translation?: { text?: string; language?: string }[];
      };
    };
  }[];
};

export interface DecodedAlert {
  id: string;
  routeIds: string[];
  stopIds: string[];
  /** Informed routes, with the direction or trip when the alert narrows to one. */
  entities: { routeId: string; directionId?: number; tripId?: string }[];
  /** Epoch ms. */
  periods: { start?: number; end?: number }[];
  cause?: number;
  effect?: number;
  header: string;
  description: string;
}

const english = (t?: {
  translation?: { text?: string; language?: string }[];
}) =>
  (
    t?.translation?.find((x) => !x.language || x.language.startsWith("en"))
    ?? t?.translation?.[0]
  )?.text ?? "";

/** Service alerts (all routes; callers filter to theirs). */
export async function fetchAlerts(
  up: Upstream,
  signal?: AbortSignal,
): Promise<DecodedAlert[]> {
  const { feed } = await fetchFeed(up, "alerts", signal);
  const out: DecodedAlert[] = [];
  for (const e of feed.entity ?? []) {
    const a = e.alert;
    if (!a || !e.id) continue;
    // Plain text, whatever the feed sends (Calgary's is HTML, its effect in the markup).
    const text = alertText(english(a.headerText), english(a.descriptionText));
    const effect = a.effect ?? text.effect;
    out.push({
      id: e.id,
      routeIds: [
        ...new Set(
          (a.informedEntity ?? [])
            .map((x) => x.routeId)
            .filter((x): x is string => Boolean(x)),
        ),
      ],
      stopIds: [
        ...new Set(
          (a.informedEntity ?? [])
            .map((x) => x.stopId)
            .filter((x): x is string => Boolean(x)),
        ),
      ],
      entities: [
        ...new Map(
          (a.informedEntity ?? [])
            .filter((x) => x.routeId)
            .map((x) => {
              const ent: DecodedAlert["entities"][number] = {
                routeId: x.routeId!,
              };
              if (x.directionId !== undefined && x.directionId !== null)
                ent.directionId = x.directionId;
              if (x.trip?.tripId) ent.tripId = x.trip.tripId;
              return [JSON.stringify(ent), ent] as const;
            }),
        ).values(),
      ],
      periods: (a.activePeriod ?? []).map((p) => ({
        ...(p.start ? { start: p.start * 1000 } : {}),
        ...(p.end ? { end: p.end * 1000 } : {}),
      })),
      ...(a.cause !== undefined ? { cause: a.cause } : {}),
      ...(effect !== undefined ? { effect } : {}),
      header: text.header,
      description: text.description,
    });
  }
  return out;
}

/**
 * A request that failed in the network (connecting, or the connection dropping) rather than with an
 * HTTP status or a timeout of our own: worth retrying soon (config/server/server.json → pollRetry).
 */
export class NetworkError extends Error {}

/**
 * A response that isn't a whole GTFS-RT message: Calgary's files are sometimes cut short at a 4 KiB
 * boundary, with a Content-Length to match (config/feeds/calgary-transit/README.md#real-time). The
 * next version of the file is usually whole, so this is retried soon too.
 */
export class UndecodableError extends Error {}

/**
 * Rethrows a failure of `fetch` or of reading its body as a NetworkError naming its cause (undici says
 * only "fetch failed", with the reason in `cause`), unless our own signal ended it.
 */
function networkError(e: unknown, what: string, signal?: AbortSignal): never {
  if (signal?.aborted || !(e instanceof TypeError)) throw e;
  let cause: unknown = e.cause;
  if (cause instanceof AggregateError && cause.errors.length)
    cause = cause.errors[0];
  const detail =
    cause instanceof Error ?
      ` (${(cause as { code?: string }).code ?? cause.name}: ${cause.message})`
    : "";
  // Undici's causes name the host, never the path or query (where a key would be).
  throw new NetworkError(`${what}: ${e.message}${detail}`);
}

async function fetchFeed(
  up: Upstream,
  endpoint: keyof FeedRealtime["urls"],
  signal?: AbortSignal,
): Promise<{ feed: FeedObject; bytes: number }> {
  // Never include the URL in errors: it may contain the key.
  const what = `${up.name} ${endpoint}`;
  const res = await fetch(realtimeUrl(up.rt, endpoint, up.apiKey), {
    headers: { "User-Agent": "Transitopia (+https://www.transitopia.org)" },
    signal: signal ?? null,
  }).catch((e: unknown) => networkError(e, what, signal));
  if (!res.ok) throw new Error(`${what}: HTTP ${res.status}`);
  const buf = new Uint8Array(
    await res
      .arrayBuffer()
      .catch((e: unknown) => networkError(e, what, signal)),
  );
  const { FeedMessage } = GtfsRealtimeBindings.transit_realtime;
  let msg;
  try {
    msg = FeedMessage.decode(buf);
  } catch (e) {
    throw new UndecodableError(
      `${what}: ${buf.byteLength} bytes that don't decode (${e instanceof Error ? e.message : String(e)})`,
    );
  }
  const feed = FeedMessage.toObject(msg, {
    longs: Number,
    enums: Number,
  }) as FeedObject;
  return { feed, bytes: buf.byteLength };
}

export async function fetchPositions(
  up: Upstream,
  signal?: AbortSignal,
): Promise<DecodedPositions> {
  const { feed, bytes } = await fetchFeed(up, "positions", signal);
  const headerTs = (feed.header?.timestamp ?? Date.now() / 1000) * 1000;
  const positions: DecodedPosition[] = [];
  for (const e of feed.entity ?? []) {
    const v = e.vehicle;
    const lat = v?.position?.latitude;
    const lon = v?.position?.longitude;
    const vehicleId = v?.vehicle?.id;
    if (!v || lat === undefined || lon === undefined || !vehicleId) continue;
    const p: DecodedPosition = { vehicleId, lat, lon };
    if (v.vehicle?.label) p.label = v.vehicle.label;
    if (v.trip?.tripId) p.tripId = v.trip.tripId;
    if (v.trip?.routeId) p.routeId = v.trip.routeId;
    if (v.position?.bearing !== undefined) p.bearing = v.position.bearing;
    if (v.timestamp) p.ts = v.timestamp * 1000;
    if (v.currentStopSequence !== undefined) p.stopSeq = v.currentStopSequence;
    if (v.stopId) p.stopId = v.stopId;
    if (v.currentStatus !== undefined) p.status = v.currentStatus;
    positions.push(p);
  }
  return { headerTs, positions, bytes };
}

/** Trip updates: delays per trip, and trips cancelled or skipping stops. */
export async function fetchTripUpdates(
  up: Upstream,
  signal?: AbortSignal,
): Promise<{
  delays: TripDelays;
  /** Stops with a predicted time and no delay (Calgary's are all like this). */
  times: TripTimes;
  changes: TripChange[];
  trips: TripRef[];
  headerTs: number | undefined;
  bytes: number;
}> {
  const { feed, bytes } = await fetchFeed(up, "tripUpdates", signal);
  const delays: TripDelays = new Map();
  const times: TripTimes = new Map();
  const changes: TripChange[] = [];
  const trips: TripRef[] = [];
  for (const e of feed.entity ?? []) {
    const tu = e.tripUpdate;
    const tripId = tu?.trip?.tripId;
    if (!tu || !tripId) continue;
    const cancelled = tu.trip?.scheduleRelationship === TRIP_CANCELED;
    const bySeq: [number, number][] = [];
    const skippedStopIds: string[] = [];
    const timed: [number, number][] = [];
    for (const u of tu.stopTimeUpdate ?? []) {
      if (u.scheduleRelationship === STOP_SKIPPED) {
        if (u.stopId) skippedStopIds.push(u.stopId);
        continue;
      }
      const d = u.arrival?.delay ?? u.departure?.delay;
      if (u.stopSequence === undefined) continue;
      if (d !== undefined) bySeq.push([u.stopSequence, d]);
      else {
        const t = u.arrival?.time ?? u.departure?.time;
        if (t) timed.push([u.stopSequence, t]);
      }
    }
    const ref: TripRef = { tripId, stopDelays: bySeq.length };
    if (tu.trip?.routeId) ref.routeId = tu.trip.routeId;
    if (tu.trip?.startDate) ref.startDate = tu.trip.startDate;
    trips.push(ref);
    if (cancelled || skippedStopIds.length) {
      const c: TripChange = { tripId, cancelled, skippedStopIds };
      if (tu.trip?.routeId) c.routeId = tu.trip.routeId;
      if (tu.trip?.startDate) c.startDate = tu.trip.startDate;
      changes.push(c);
    }
    if (cancelled) continue;
    bySeq.sort((a, b) => a[0] - b[0]);
    delays.set(tripId, { bySeq, trip: tu.delay });
    if (timed.length)
      times.set(tripId, { startDate: tu.trip?.startDate, bySeq: timed });
  }
  const headerTs =
    feed.header?.timestamp ? feed.header.timestamp * 1000 : undefined;
  return { delays, times, changes, trips, headerTs, bytes };
}

/**
 * Adds delays worked out from predicted times (`times`) to `delays`: each stop's predicted time less
 * its scheduled time on the trip's service date, for stops without a delay of their own. The date is
 * the trip's start_date where it's sent; otherwise whichever date in `schedule` running the trip
 * puts it closest to its timetable (a trip_id usually runs every day, and after midnight yesterday's
 * trips are still out). Trips not in `schedule` are left as they are.
 *
 * Times stamped on the wrong day are counted from that day: Calgary's evening predictions are a day
 * ahead (config/feeds/calgary-transit/README.md#real-time), and no bus is half a day early or late.
 */
export function delaysFromTimes(
  delays: TripDelays,
  times: TripTimes,
  /** Each service date's scheduled stop times (scheduledStopTimes). */
  schedule: ReadonlyMap<ServiceDate, ReadonlyMap<string, TripStopTimes>>,
  tz: string,
): void {
  const dayStart = new Map<ServiceDate, number>();
  const startOf = (d: ServiceDate) => {
    let s = dayStart.get(d);
    if (s === undefined) dayStart.set(d, (s = serviceDayStart(d, tz) / 1000));
    return s;
  };
  for (const [tripId, t] of times) {
    const dates =
      t.startDate && isServiceDate(t.startDate) ?
        [t.startDate]
      : [...schedule.keys()];
    let best: [number, number][] | undefined;
    let bestErr = Infinity;
    for (const date of dates) {
      const st = schedule.get(date)?.get(tripId);
      if (!st) continue;
      const pairs: [seq: number, at: number, scheduled: number][] = [];
      for (const [seq, at] of t.bySeq) {
        const i = indexOfSeq(st.seq, seq);
        if (i >= 0) pairs.push([seq, at, st.s[i]!]);
      }
      if (!pairs.length) continue;
      // The day the times were stamped on: the trip's, unless the stop nearest its timetable is
      // more than half a day off.
      let start = startOf(date);
      const nearest = pairs.reduce((a, b) =>
        Math.abs(b[1] - start - b[2]) < Math.abs(a[1] - start - a[2]) ? b : a,
      );
      const days = Math.round((nearest[1] - start - nearest[2]) / DAY_S);
      if (days) start = startOf(addDays(date, days));
      const out = pairs.map(([seq, at, s]): [number, number] => [
        seq,
        Math.round(at - start - s),
      ]);
      const err = Math.min(...out.map(([, d]) => Math.abs(d)));
      if (err < bestErr) [best, bestErr] = [out, err];
    }
    if (!best) continue;
    const d = delays.get(tripId) ?? { bySeq: [] };
    const have = new Set(d.bySeq.map(([seq]) => seq));
    d.bySeq.push(...best.filter(([seq]) => !have.has(seq)));
    d.bySeq.sort((a, b) => a[0] - b[0]);
    delays.set(tripId, d);
  }
}

const DAY_S = 86_400;

/** Binary search in a sorted Int32Array; -1 if absent. */
function indexOfSeq(a: Int32Array, v: number): number {
  let lo = 0;
  let hi = a.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const x = a[mid]!;
    if (x === v) return mid;
    if (x < v) lo = mid + 1;
    else hi = mid - 1;
  }
  return -1;
}

/** What a trip-updates poll held, and how well it matched the buses in the latest positions poll. */
export interface TripFeedSummary {
  /** When it was polled (epoch ms). */
  at: number;
  bytes: number;
  /** Age of the feed's own timestamp when polled (s), if it has one. */
  headerAgeS: number | null;
  trips: number;
  /** Trips with at least one stop delay. */
  withStopDelays: number;
  /** Trips that a bus in the latest positions poll is running. */
  matched: number;
  /** Buses on a trip in the latest positions poll, and how many of their trips are in the feed. */
  busesOnTrips: number;
  busesMatched: number;
  /** A few trips in the feed no bus reports, and buses' trips missing from it, to compare. */
  unmatchedTrips: TripRef[];
  unmatchedBuses: { tripId: string; routeId?: string }[];
}

/** Unmatched examples kept in a summary. */
const SUMMARY_SAMPLES = 5;

export function tripFeedSummary(
  feed: { trips: TripRef[]; headerTs: number | undefined; bytes: number },
  /** Trip id → route id of each bus on a trip in the latest positions poll. */
  buses: ReadonlyMap<string, string | undefined>,
  at: number,
): TripFeedSummary {
  const inFeed = new Set(feed.trips.map((t) => t.tripId));
  const unmatchedTrips = feed.trips.filter((t) => !buses.has(t.tripId));
  const unmatchedBuses = [...buses].filter(([id]) => !inFeed.has(id));
  return {
    at,
    bytes: feed.bytes,
    headerAgeS:
      feed.headerTs === undefined ?
        null
      : Math.round((at - feed.headerTs) / 1000),
    trips: feed.trips.length,
    withStopDelays: feed.trips.filter((t) => t.stopDelays > 0).length,
    matched: feed.trips.length - unmatchedTrips.length,
    busesOnTrips: buses.size,
    busesMatched: buses.size - unmatchedBuses.length,
    unmatchedTrips: unmatchedTrips.slice(0, SUMMARY_SAMPLES),
    unmatchedBuses: unmatchedBuses
      .slice(0, SUMMARY_SAMPLES)
      .map(([tripId, routeId]) => (routeId ? { tripId, routeId } : { tripId })),
  };
}

/** Delay at the vehicle's current/next stop. */
export function delayFor(
  delays: TripDelays,
  tripId: string | undefined,
  stopSeq: number | undefined,
): number | undefined {
  if (!tripId) return undefined;
  const d = delays.get(tripId);
  if (!d) return undefined;
  if (stopSeq !== undefined) {
    const next = d.bySeq.find(([seq]) => seq >= stopSeq);
    if (next) return next[1];
  }
  return d.bySeq[0]?.[1] ?? d.trip;
}
