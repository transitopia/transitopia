// Schedule-based vehicle positions: a pure function of (plan, service date, time). This is the
// "estimated" layer for every mode; SkyTrain will switch to track-level movements (packages/transit-core/DESIGN.md#movements-and-playback),
// and buses overlay real-time observations on top (§4.5).

import { stationOfStop } from "../plan/stations.ts";
import { timetableLabel } from "../plan/display.ts";
import {
  bearingDeg,
  cumulativeLengths,
  pointAlong,
  type LonLat,
} from "../geo.ts";
import { indexCalendar } from "../gtfs/calendar.ts";
import { serviceDayStart, type ServiceDate } from "../time.ts";
import type {
  Bounds,
  PlanPattern,
  PlanRoute,
  PlanStop,
  PlanTrip,
  ServicePlan,
} from "../plan/types.ts";
import {
  distanceAt,
  kinematicsFor,
  minLegTime,
  solveLeg,
  speedAt,
  type Kinematics,
  type KinematicsConfig,
  type LegProfile,
} from "../movement/kinematics.ts";

export type Provenance = "observed" | "interpolated" | "estimated";
/** `held`: stopped between stations by signalling (dispatched SkyTrain plans). */
export type VehicleStatus =
  "moving" | "dwell" | "layover" | "turnback" | "pullout" | "pullin" | "held";

export interface VehicleState {
  /** Stable across consecutive trips of the same vehicle, where known: unique only within its feed. */
  id: string;
  /** The feed it's from (ServicePlan.feed): its id and route key are that feed's. */
  feed: string;
  routeKey: string;
  mode: PlanRoute["mode"];
  tripId: string;
  headsign: string;
  lon: number;
  lat: number;
  /** Degrees clockwise from north. */
  bearing: number;
  /** m/s, where known. */
  speed?: number | undefined;
  status: VehicleStatus;
  /** Stop the vehicle is at (dwell/layover) or heading to (moving). */
  stopName?: string | undefined;
  /** That stop's GTFS stop_id (in its feed's plan). */
  stopId?: string | undefined;
  provenance: Provenance;
  source: string;
  /** Caveat about this position or its data, shown in the inspect panel. */
  note?: string | undefined;
  serviceDate: ServiceDate;
  /** Real-time vehicle label (e.g. bus fleet number), when observed. */
  label?: string | undefined;
  /** Seconds late (+) or early (−), when known. */
  delay?: number | undefined;
  /** Epoch ms of the real-time fix this position is based on (observed/interpolated only). */
  observedAt?: number | undefined;
  /** Inferred physical train run (SkyTrain), e.g. "expo-012". */
  runId?: string | undefined;
  /** Tail-to-head polyline along the track, for drawing trains around curves. */
  shape?: [number, number][] | undefined;
  /** Position on the track graph (track-level playback only). */
  track?: { seg: string; offset: number };
  /** Observed consist (corrections), e.g. { type: 'Mk III', cars: 4 } or { name: 'Burrard Pacific Breeze' }. */
  consist?: {
    name?: string | undefined;
    type?: string | undefined;
    cars?: number | undefined;
    carNumbers?: string[] | undefined;
  };
  length: number;
  width: number;
}

/**
 * Layover at a terminus is shown only if the vehicle's next trip starts within this many seconds.
 * (Published plans' late trip files allow for it: LATE_MARGIN_S in plan/published.ts.)
 */
const MAX_LAYOVER_S = 45 * 60;

export interface PreparedTrip {
  /** The same vehicle's next trip, when it lays over for it at this trip's last stop. */
  next?: PreparedTrip;
  trip: PlanTrip;
  pattern: PlanPattern;
  route: PlanRoute;
  kin: Kinematics;
  vehicleId: string;
  /** Effective arrival/departure (absolute service seconds), after modelled dwell is carved out. */
  arr: Float64Array;
  dep: Float64Array;
  /** Last time this trip's vehicle is shown (includes layover before the next trip in its block). */
  visibleUntil: number;
  legs: (LegProfile | undefined)[];
}

export interface PreparedPlan {
  plan: ServicePlan;
  routes: Map<string, PlanRoute>;
  tripIndex: Map<string, PreparedTrip>;
  stopById: Map<string, PlanStop>;
  shapeCum: Map<string, Float64Array>;
  servicesOn: (date: ServiceDate) => Set<string>;
  /** Per service_id, trips sorted by start time. */
  tripsByService: Map<string, PreparedTrip[]>;
  /** Longest visible span of any trip per service, for bounding the search window. */
  maxSpanByService: Map<string, number>;
}

export function preparePlan(
  plan: ServicePlan,
  kinCfg: KinematicsConfig,
): PreparedPlan {
  const routes = new Map(plan.routes.map((r) => [r.key, r]));
  const shapeCum = new Map<string, Float64Array>();
  for (const [id, coords] of Object.entries(plan.shapes))
    shapeCum.set(id, cumulativeLengths(coords));
  const byService = new Map<string, PlanTrip[]>();
  for (const trip of plan.trips) {
    let list = byService.get(trip.service);
    if (!list) byService.set(trip.service, (list = []));
    list.push(trip);
  }
  const tripsByService = new Map<string, PreparedTrip[]>();
  const maxSpanByService = new Map<string, number>();
  const tripIndex = new Map<string, PreparedTrip>();
  for (const [service, trips] of byService) {
    const { list, maxSpan } = prepareService(plan, routes, kinCfg, trips);
    tripsByService.set(service, list);
    maxSpanByService.set(service, maxSpan);
    for (const t of list) tripIndex.set(t.trip.id, t);
  }
  const stopById = new Map(plan.stops.map((s) => [s.id, s]));
  return {
    plan,
    routes,
    tripIndex,
    stopById,
    shapeCum,
    servicesOn: indexCalendar(plan.calendar),
    tripsByService,
    maxSpanByService,
  };
}

/**
 * The prepared plan with these services' trips replaced (by every trip of each loaded so far): a
 * new object, so whatever is cached per prepared plan is worked out again. For the browser, which
 * loads trips by service (packages/transit-core/DESIGN.md#published-plans); `plan.trips` is
 * left as it is.
 */
export function withServiceTrips(
  pp: PreparedPlan,
  services: ReadonlyMap<string, readonly PlanTrip[]>,
  kinCfg: KinematicsConfig,
): PreparedPlan {
  const tripIndex = new Map(pp.tripIndex);
  const tripsByService = new Map(pp.tripsByService);
  const maxSpanByService = new Map(pp.maxSpanByService);
  for (const [service, trips] of services) {
    const { list, maxSpan } = prepareService(pp.plan, pp.routes, kinCfg, trips);
    for (const t of pp.tripsByService.get(service) ?? [])
      tripIndex.delete(t.trip.id);
    for (const t of list) tripIndex.set(t.trip.id, t);
    tripsByService.set(service, list);
    maxSpanByService.set(service, maxSpan);
  }
  return { ...pp, tripIndex, tripsByService, maxSpanByService };
}

/** One service's trips, prepared, sorted by start and chained into layovers; and the longest a trip is shown. */
function prepareService(
  plan: ServicePlan,
  routes: Map<string, PlanRoute>,
  kinCfg: KinematicsConfig,
  trips: readonly PlanTrip[],
): { list: PreparedTrip[]; maxSpan: number } {
  const list: PreparedTrip[] = [];
  // One per route, shared by its trips.
  const kins = new Map<string, Kinematics>();
  for (const trip of trips) {
    const pattern = plan.patterns[trip.pattern]!;
    const route = routes.get(pattern.route)!;
    let kin = kins.get(route.key);
    if (!kin)
      kins.set(route.key, (kin = kinematicsFor(kinCfg, route.mode, route.key)));
    const n = trip.arr.length;
    const arr = new Float64Array(n);
    const dep = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const a = trip.start + trip.arr[i]!;
      const d = trip.start + (trip.dep ?? trip.arr)[i]!;
      // Where the schedule has no dwell, centre a modelled dwell on the scheduled time.
      const half = d - a < kin.dwell ? (kin.dwell - (d - a)) / 2 : 0;
      arr[i] = i === 0 ? a : a - half;
      dep[i] = i === n - 1 ? d : d + half;
    }
    if (kin.profile === "trapezoid" && n > 2)
      retime(trip, pattern.dist, kin, arr, dep);
    // Keep legs non-negative if dwell carving over-ran a very short scheduled hop.
    for (let i = 1; i < n; i++) {
      if (arr[i]! < dep[i - 1]!) {
        const mid = (arr[i]! + dep[i - 1]!) / 2;
        arr[i] = mid;
        dep[i - 1] = mid;
      }
      if (dep[i]! < arr[i]!) dep[i] = arr[i]!;
    }
    list.push({
      trip,
      pattern,
      route,
      kin,
      vehicleId:
        trip.block ?
          `${route.key}:${trip.service}:${trip.block}`
        : `${route.key}:trip:${trip.id}`,
      arr,
      dep,
      visibleUntil: arr[n - 1]!,
      // Each solved when first needed.
      legs: [],
    });
  }

  list.sort((x, y) => x.trip.start - y.trip.start);
  // Layover: hold the vehicle at its last stop until its block's next trip departs from there.
  const byBlock = new Map<string, PreparedTrip[]>();
  for (const t of list) {
    if (!t.trip.block) continue;
    let b = byBlock.get(t.vehicleId);
    if (!b) byBlock.set(t.vehicleId, (b = []));
    b.push(t);
  }
  const stationOf = stationOfStop(plan);
  for (const b of byBlock.values()) {
    for (let i = 0; i + 1 < b.length; i++) {
      const cur = b[i]!;
      const next = b[i + 1]!;
      const lastStop =
        plan.stops[cur.pattern.stops[cur.pattern.stops.length - 1]!]!;
      const firstStop = plan.stops[next.pattern.stops[0]!]!;
      const gap = next.dep[0]! - cur.visibleUntil;
      if (
        gap >= 0
        && gap <= MAX_LAYOVER_S
        && sameStation(lastStop, firstStop, stationOf)
      ) {
        cur.visibleUntil = next.trip.start;
        cur.next = next;
      }
    }
  }
  let maxSpan = 0;
  for (const t of list)
    maxSpan = Math.max(maxSpan, t.visibleUntil - t.trip.start);
  return { list, maxSpan };
}

/** GTFS rail times are rounded to the minute; retimed stops stay within this of the timetable (s). */
const RETIME_TOLERANCE_S = 45;

/**
 * Re-time a trip within its fixed first departure and last arrival so each hop gets time in
 * proportion to its physical minimum (distance, acceleration, top speed) plus modelled dwell.
 * Minute-rounded GTFS times otherwise make some hops impossibly short and others slack. Each stop
 * stays within RETIME_TOLERANCE_S of its timetabled time. Mutates arr/dep.
 */
function retime(
  trip: PlanTrip,
  dist: number[],
  kin: Kinematics,
  arr: Float64Array,
  dep: Float64Array,
): void {
  const n = arr.length;
  const sched = (i: number) =>
    trip.start + (trip.arr[i]! + (trip.dep ?? trip.arr)[i]!) / 2;
  const dwell = (i: number) =>
    i === 0 || i === n - 1 ?
      0
    : Math.max(kin.dwell, (trip.dep ?? trip.arr)[i]! - trip.arr[i]!);
  const move: number[] = [];
  for (let i = 0; i + 1 < n; i++)
    move.push(minLegTime(Math.max(0, dist[i + 1]! - dist[i]!), kin));
  const t0 = dep[0]!;
  let need = 0;
  for (let i = 0; i + 1 < n; i++)
    need += move[i]! + (i + 1 < n - 1 ? dwell(i + 1) : 0);
  if (need <= 0) return;
  // The final arrival is minute-rounded too: let it slip a little rather than race the last hop.
  arr[n - 1] = Math.max(
    arr[n - 1]!,
    Math.min(arr[n - 1]! + RETIME_TOLERANCE_S / 1.5, t0 + need),
  );
  dep[n - 1] = Math.max(dep[n - 1]!, arr[n - 1]!);
  const total = arr[n - 1]! - t0;
  const k = total / need;
  let t = t0;
  for (let i = 1; i < n - 1; i++) {
    t += move[i - 1]! * k;
    const d = dwell(i) * k;
    // Keep the dwell's centre near the timetabled time.
    const centre = Math.min(
      sched(i) + RETIME_TOLERANCE_S,
      Math.max(sched(i) - RETIME_TOLERANCE_S, t + d / 2),
    );
    arr[i] = centre - d / 2;
    dep[i] = centre + d / 2;
    t = dep[i]!;
  }
  // Tolerance clamps can squeeze later hops: walk backwards pulling stops earlier (within
  // tolerance) until each hop has at least its (proportionally scaled) minimum time.
  const kk = Math.min(1, k);
  for (let i = n - 2; i >= 1; i--) {
    const latestDep = arr[i + 1]! - move[i]! * kk;
    if (dep[i]! <= latestDep) continue;
    const floor = sched(i) - RETIME_TOLERANCE_S - (dep[i]! - arr[i]!) / 2;
    const shift = Math.min(
      dep[i]! - latestDep,
      Math.max(0, arr[i]! - Math.max(floor, dep[i - 1]!)),
    );
    arr[i] = arr[i]! - shift;
    dep[i] = dep[i]! - shift;
  }
  // Last resort for the final hop: arrive a little later.
  const lastNeed = dep[n - 2]! + move[n - 2]! * kk;
  if (arr[n - 1]! < lastNeed) {
    arr[n - 1] = Math.min(lastNeed, arr[n - 1]! + RETIME_TOLERANCE_S / 1.5);
    dep[n - 1] = Math.max(dep[n - 1]!, arr[n - 1]!);
  }
}

function sameStation(
  a: PlanStop,
  b: PlanStop,
  stationOf: (stopId: string) => string | undefined,
): boolean {
  const station = stationOf(a.id);
  return (
    a.id === b.id
    || (a.parent !== undefined && a.parent === b.parent)
    || (station !== undefined && station === stationOf(b.id))
    || a.name === b.name
  );
}

/** First index in a start-sorted list with start >= t. */
function lowerBound(list: PreparedTrip[], t: number): number {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid]!.trip.start < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export interface ScheduleQuery {
  serviceDate: ServiceDate;
  /** Seconds since the service day's start (may exceed 86400 for after-midnight service). */
  sec: number;
  routes?: Set<string> | undefined;
  /** Paces trips between their timetable times (e.g. buses, with learned stops and slow sections). */
  pacer?: TripPacer | undefined;
  /** Only vehicles that may be in an area (viewport culling); undefined for every one. */
  within?: Within | undefined;
}

/**
 * An area vehicles are wanted in (packages/transit-map/README.md#rendering, viewport culling): a
 * vehicle that can't be in it isn't computed, unless its route is in `except` (a card needs it).
 * Conservative: some vehicles computed are outside it, never the other way round.
 */
export interface Within {
  bounds: Bounds;
  /** Route keys whose vehicles are computed wherever they are. */
  except?: ReadonlySet<string> | undefined;
}

const shapeBoundsCache = new WeakMap<
  ServicePlan["shapes"],
  Map<string, Bounds | null>
>();

/** A shape's bbox (cached per plan), or null for an unknown or empty shape. */
export function shapeBounds(
  plan: Pick<ServicePlan, "shapes">,
  shape: string,
): Bounds | null {
  let byShape = shapeBoundsCache.get(plan.shapes);
  if (!byShape) shapeBoundsCache.set(plan.shapes, (byShape = new Map()));
  let b = byShape.get(shape);
  if (b === undefined) {
    b = null;
    for (const [lon, lat] of plan.shapes[shape] ?? [])
      b =
        b ?
          [
            Math.min(b[0], lon),
            Math.min(b[1], lat),
            Math.max(b[2], lon),
            Math.max(b[3], lat),
          ]
        : [lon, lat, lon, lat];
    byShape.set(shape, b);
  }
  return b;
}

/** Whether a trip's vehicle may be within the area: its route is excepted, or its shape reaches it. */
function tripWithin(
  pp: PreparedPlan,
  t: PreparedTrip,
  w: Within,
  shapeOverride: string | undefined,
): boolean {
  if (w.except?.has(t.route.key)) return true;
  const b = shapeBounds(pp.plan, shapeOverride ?? t.pattern.shape);
  const a = w.bounds;
  return !b || (b[0] <= a[2] && a[0] <= b[2] && b[1] <= a[3] && a[1] <= b[3]);
}

/**
 * Position along a trip's shape at a service-day time strictly between its first departure and last
 * arrival, or undefined to use the default timetable interpolation. speed 0 = standing at a stop.
 */
export type TripPacer = (
  trip: PreparedTrip,
  sec: number,
  serviceDate: ServiceDate,
) => { along: number; speed: number } | undefined;

/**
 * Adjustments for timetable vehicles: observations (see reconcileScheduled) and delays carried
 * forward from real-time data (see packages/transit-core/src/rt/carry.ts).
 */
export interface ScheduleCorrections {
  /**
   * trip_id → time anchors (scheduled service seconds → shift), sorted by `sched`. The shift is
   * linear between anchors and constant beyond them, so a vessel that leaves late and makes up time
   * crossing is late by less on arrival. `estimate` (a source label) marks a projected delay rather
   * than a sighting: positions stay provenance 'estimated'.
   */
  trips: Map<
    string,
    {
      anchors: { sched: number; shift: number }[];
      observed: { t: number; source: string }[];
      estimate?: string;
    }
  >;
  cancelled: Set<string>;
  consists: Map<string, NonNullable<VehicleState["consist"]>>;
  /**
   * Pattern id → shape to draw it along instead of its own (a ferry day using another berth pair,
   * ServicePlan.ferry). Timing is unchanged: distance along the pattern is scaled to the shape.
   */
  shapes?: Map<number, string>;
}

/** Trip → the trip laying over for it (the inverse of PreparedTrip.next), per plan. */
const prevCache = new WeakMap<PreparedPlan, Map<string, PreparedTrip>>();
const specialCache = new WeakMap<ScheduleCorrections, Set<PreparedTrip>>();
/** Trips drawn by the corrected pass: corrected or cancelled, or laying over for a corrected trip. */
function specialTrips(
  pp: PreparedPlan,
  corr: ScheduleCorrections,
): Set<PreparedTrip> {
  let s = specialCache.get(corr);
  if (!s) {
    let prev = prevCache.get(pp);
    if (!prev) {
      prev = new Map();
      for (const t of pp.tripIndex.values())
        if (t.next) prev.set(t.next.trip.id, t);
      prevCache.set(pp, prev);
    }
    s = new Set();
    for (const id of [...corr.trips.keys(), ...corr.cancelled]) {
      const t = pp.tripIndex.get(id);
      if (t) s.add(t);
    }
    for (const id of corr.trips.keys()) {
      const p = prev.get(id);
      if (p) s.add(p);
    }
    specialCache.set(corr, s);
  }
  return s;
}

type Anchors = { sched: number; shift: number }[];

/** Shift (s) at scheduled time `s`. */
export function shiftAt(anchors: Anchors | undefined, s: number): number {
  if (!anchors?.length) return 0;
  if (s <= anchors[0]!.sched) return anchors[0]!.shift;
  for (let i = 1; i < anchors.length; i++) {
    const a = anchors[i - 1]!;
    const b = anchors[i]!;
    if (s <= b.sched)
      return (
        a.shift + ((b.shift - a.shift) * (s - a.sched)) / (b.sched - a.sched)
      );
  }
  return anchors[anchors.length - 1]!.shift;
}

/** Scheduled time whose corrected time is `real` (inverse of s ↦ s + shiftAt(s)). */
export function schedAt(anchors: Anchors | undefined, real: number): number {
  if (!anchors?.length) return real;
  const first = anchors[0]!;
  if (real <= first.sched + first.shift) return real - first.shift;
  for (let i = 1; i < anchors.length; i++) {
    const a = anchors[i - 1]!;
    const b = anchors[i]!;
    const ra = a.sched + a.shift;
    const rb = b.sched + b.shift;
    if (real <= rb)
      return rb > ra ?
          a.sched + ((b.sched - a.sched) * (real - ra)) / (rb - ra)
        : b.sched;
  }
  const last = anchors[anchors.length - 1]!;
  return real - last.shift;
}

/** Positions within this of an observation count as observed (s). */
const OBSERVED_S = 90;

export function scheduledVehicles(
  pp: PreparedPlan,
  q: ScheduleQuery,
  corr?: ScheduleCorrections,
): VehicleState[] {
  const out: VehicleState[] = [];
  // A trip is handled separately when it, or the trip it lays over for, is corrected.
  const special = corr ? specialTrips(pp, corr) : new Set<PreparedTrip>();
  for (const service of pp.servicesOn(q.serviceDate)) {
    const list = pp.tripsByService.get(service);
    if (!list) continue;
    const span = pp.maxSpanByService.get(service) ?? 0;
    const hi = lowerBound(list, q.sec + 1e-9);
    for (let i = lowerBound(list, q.sec - span); i < hi; i++) {
      const t = list[i]!;
      // A chained trip hands over to its next trip at the departure instant; don't draw both.
      if (q.sec > t.visibleUntil || (t.next && q.sec === t.visibleUntil))
        continue;
      if (q.routes && !q.routes.has(t.route.key)) continue;
      if (special.has(t)) continue;
      if (
        q.within
        && !tripWithin(pp, t, q.within, corr?.shapes?.get(t.pattern.id))
      )
        continue;
      const v = positionOnTrip(
        pp,
        t,
        q.sec,
        q.serviceDate,
        q.pacer,
        corr?.shapes?.get(t.pattern.id),
      );
      const consist = corr?.consists.get(t.vehicleId);
      if (consist) v.consist = consist;
      out.push(v);
    }
    if (!corr) continue;
    for (const t of special) {
      if (
        t.trip.service !== service
        || corr.cancelled.has(t.trip.id)
        || (q.routes && !q.routes.has(t.route.key))
        || (q.within
          && !tripWithin(pp, t, q.within, corr.shapes?.get(t.pattern.id)))
      )
        continue;
      const c = corr.trips.get(t.trip.id);
      const lastArr = t.arr[t.arr.length - 1]!;
      const startShift = shiftAt(c?.anchors, t.trip.start);
      const endShift = shiftAt(c?.anchors, lastArr);
      // Real-time window: warped trip, then (if chained) layover until the next trip's corrected start.
      const nextShift =
        t.next ?
          shiftAt(corr.trips.get(t.next.trip.id)?.anchors, t.next.trip.start)
        : 0;
      const until =
        t.next ?
          Math.max(lastArr + endShift, t.next.trip.start + nextShift)
        : Math.max(lastArr + endShift, t.visibleUntil + endShift);
      if (
        q.sec < t.trip.start + startShift
        || q.sec > until
        || (t.next
          && q.sec === until
          && until === t.next.trip.start + nextShift)
      )
        continue;
      const sched =
        q.sec > lastArr + endShift ? lastArr : schedAt(c?.anchors, q.sec);
      const shift = shiftAt(c?.anchors, sched);
      const v = positionOnTrip(
        pp,
        t,
        sched,
        q.serviceDate,
        q.pacer,
        corr.shapes?.get(t.pattern.id),
      );
      const obs = c?.observed.find((o) => Math.abs(o.t - q.sec) <= OBSERVED_S);
      const nextObs =
        t.next ?
          corr.trips
            .get(t.next.trip.id)
            ?.observed.find((o) => Math.abs(o.t - q.sec) <= OBSERVED_S)
        : undefined;
      const seen = obs ?? nextObs;
      const estimate =
        c?.estimate
        ?? (t.next ? corr.trips.get(t.next.trip.id)?.estimate : undefined);
      if (estimate && !seen) {
        // A projected delay: still an estimate, just a better one.
        if (shift !== 0 || nextShift !== 0)
          v.source = `${estimate} + ${v.source}`;
        if (shift !== 0 && q.sec <= lastArr + endShift)
          v.delay = Math.round(shift);
      } else if (seen || shift !== 0 || nextShift !== 0) {
        v.provenance = seen ? "observed" : "interpolated";
        const sources = [
          ...new Set(
            [
              ...(c?.observed ?? []),
              ...(t.next ?
                (corr.trips.get(t.next.trip.id)?.observed ?? [])
              : []),
            ].map((o) => o.source),
          ),
        ];
        v.source = `${sources.join(", ") || "observation"} + ${v.source}`;
        if (seen)
          v.observedAt =
            serviceDayStart(q.serviceDate, pp.plan.timezone) + seen.t * 1000;
        if (shift !== 0 && q.sec <= lastArr + endShift)
          v.delay = Math.round(shift);
      }
      const consist = corr.consists.get(t.vehicleId);
      if (consist) v.consist = consist;
      out.push(v);
    }
  }
  return out;
}

function positionOnTrip(
  pp: PreparedPlan,
  t: PreparedTrip,
  sec: number,
  serviceDate: ServiceDate,
  pacer?: TripPacer,
  shapeOverride?: string,
): VehicleState {
  const { pattern, arr, dep, kin } = t;
  const shape =
    shapeOverride && pp.shapeCum.has(shapeOverride) ?
      shapeOverride
    : pattern.shape;
  const coords = pp.plan.shapes[shape] as LonLat[];
  const cum = pp.shapeCum.get(shape)!;
  const n = arr.length;
  let d: number;
  let status: VehicleStatus;
  let stopIdx: number;
  let speed = 0;

  const paced =
    pacer && sec > dep[0]! && sec < arr[n - 1]! ?
      pacer(t, sec, serviceDate)
    : undefined;
  if (sec >= arr[n - 1]!) {
    d = pattern.dist[n - 1]!;
    status = "layover";
    stopIdx = n - 1;
  } else if (paced) {
    d = paced.along;
    speed = paced.speed;
    // Standing: at the stop it's on; moving: heading for the next stop.
    let i = pattern.dist.findIndex((x) => x > d + (speed === 0 ? 1 : 0));
    if (i < 0) i = n - 1;
    if (speed === 0 && i > 0 && Math.abs(pattern.dist[i - 1]! - d) <= 1) i--;
    stopIdx = i;
    status = speed === 0 ? "dwell" : "moving";
  } else {
    // Last stop whose arrival is <= sec.
    let lo = 0;
    let hi = n - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (arr[mid]! <= sec) lo = mid;
      else hi = mid - 1;
    }
    const i = lo;
    if (sec <= dep[i]!) {
      d = pattern.dist[i]!;
      status = "dwell";
      stopIdx = i;
    } else {
      const leg = (t.legs[i] ??= solveLeg(
        pattern.dist[i + 1]! - pattern.dist[i]!,
        arr[i + 1]! - dep[i]!,
        kin,
      ));
      const tt = sec - dep[i]!;
      d = pattern.dist[i]! + distanceAt(leg, tt);
      speed = speedAt(leg, tt);
      // Schedule slack is held at the origin, which reads as a longer dwell.
      const holding = tt < leg.hold;
      status = holding ? "dwell" : "moving";
      stopIdx = holding ? i : i + 1;
    }
  }

  // Along another shape, the same fraction of the way.
  if (shape !== pattern.shape)
    d *=
      cum[cum.length - 1]!
      / Math.max(1, pattern.dist[pattern.dist.length - 1]!);
  const p = pointAlong(coords, cum, d);
  // Bearing from a short look-ahead gives smoother headings than the raw segment bearing.
  const ahead = pointAlong(coords, cum, Math.min(cum[cum.length - 1]!, d + 10));
  const behind = pointAlong(coords, cum, Math.max(0, d - 10));
  const bearing =
    ahead.lon === behind.lon && ahead.lat === behind.lat ?
      p.bearing
    : bearingDeg([behind.lon, behind.lat], [ahead.lon, ahead.lat]);
  const stop = pp.plan.stops[pattern.stops[stopIdx]!];
  return {
    id: t.vehicleId,
    feed: pp.plan.feed,
    routeKey: t.route.key,
    mode: t.route.mode,
    tripId: t.trip.id,
    headsign: t.trip.headsign,
    lon: p.lon,
    lat: p.lat,
    bearing,
    speed,
    status,
    stopName: stop?.name,
    stopId: stop?.id,
    provenance: "estimated",
    source: timetableLabel(pp.plan),
    serviceDate,
    length: kin.length,
    width: kin.width,
  };
}
