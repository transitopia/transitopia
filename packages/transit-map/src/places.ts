// What a station, bus exchange, bus stop or route line card shows (packages/transit-map/README.md):
// the place, the routes serving it, and its departures after the shown time from the timetable
// shifted by the real-time corrections the vehicles use (packages/transit-core/DESIGN.md#departures).

import { stationOfStop } from "@transitopia/transit-core/plan/stations.ts";
import {
  busStopTicks,
  type BusStopTick,
} from "@transitopia/transit-core/plan/bus-stops.ts";
import {
  addDays,
  serviceDayStart,
  type ServiceDate,
} from "@transitopia/transit-core/time.ts";
import type {
  PlanRoute,
  ServicePlan,
} from "@transitopia/transit-core/plan/types.ts";
import {
  bayLabel,
  byBay,
  type BusHub,
} from "@transitopia/transit-core/plan/exchanges.ts";
import type {
  PreparedPlan,
  ScheduleCorrections,
  VehicleState,
} from "@transitopia/transit-core/schedule/engine.ts";
import {
  compareGroups,
  departureFrequency,
  departuresAt,
  groupDepartures,
  placeName,
  sharedStretches,
  type SharedStretch,
  stopsOf,
  type Departure,
} from "@transitopia/transit-core/schedule/departures.ts";
import {
  routeFrequency,
  type Frequency,
  type Starts,
} from "@transitopia/transit-core/schedule/frequency.ts";
import { routeSpeed } from "@transitopia/transit-core/schedule/stops.ts";
import {
  segmentFrequency,
  sharedStart,
} from "@transitopia/transit-core/schedule/shared-segment.ts";
import {
  displayServiceDate,
  hubsOf,
  placeOfStop,
  stopFeatures,
} from "./plans.ts";
import { sharedPlace, type Place } from "./url.ts";
import { feedKey, vehicleId } from "./keys.ts";
import type { ServiceAlert } from "./alerts.ts";
import type { SelectedMarker } from "./layers/static.ts";

/** A route + destination leaving a station or stop, with its next departures. */
export interface PlaceGroup {
  route: PlanRoute;
  headsign: string;
  platforms: string[];
  /** The next few departures (cancelled ones included, marked). */
  departures: Departure[];
  /** How often it leaves in the hour from the shown time (timetable, real-time where known). */
  frequency: Frequency | undefined;
  /** Stops it leaves from (at a station: platforms or bus bays), by GTFS stop_id. */
  stopIds: string[];
  /** The vehicle on the map running its next departure (src/keys.ts → vehicleId), if that trip is drawn yet. */
  vehicle: string | undefined;
  /**
   * Where its next departure ends ("Boundary Loop"): the station or exchange that stop belongs to,
   * else the stop. Absent when that's this place (a loop).
   */
  terminus: { place: Place; name: string } | undefined;
}

/** The selected route line: how often it runs now and how many of its vehicles are out. */
export interface RouteSnapshot {
  kind: "route";
  feed: string;
  id: string;
  route: PlanRoute;
  /** How often its trips start in the hour from the shown time (timetable), better direction. */
  nextHour: Frequency | undefined;
  /** Its scheduled speed (km/h) in the hour from the shown time (`routeSpeed`); undefined without trips then. */
  speed: number | undefined;
  /** Its vehicles drawn now, and how many of them have real positions. */
  vehicles: number;
  live: number;
  /** A train line's alerts changing how it runs at the shown time. */
  alerts: ServiceAlert[];
  /** Registry ids of the data behind it, for its card's credits. */
  datasets: string[];
}

/**
 * The selected combined route (packages/transit-core/DESIGN.md#combined-routes): the routes running
 * together from one stop to another, and how often they leave its start.
 */
export interface SharedSnapshot {
  kind: "shared";
  feed: string;
  id: string;
  /** Its routes, in the plan's order; none when no route runs the stretch in this timetable. */
  routes: PlanRoute[];
  /** Where it starts and ends ("Commercial-Broadway", "17 St"). */
  from: string;
  to: string;
  /** How often its buses leave its start in the hour from the shown time (timetable). */
  nextHour: Frequency | undefined;
  /** Registry ids of the data behind it, for its card's credits. */
  datasets: string[];
}

/** The selected station, bus exchange or bus stop and what leaves it after the shown time. */
export interface PlaceSnapshot extends Place {
  kind: "station" | "exchange" | "stop";
  /** As in GTFS: "Stadium-Chinatown Station", "Eastbound E Hastings St @ Main St". */
  name: string;
  lon: number;
  lat: number;
  routes: PlanRoute[];
  groups: PlaceGroup[];
  /** Registry ids of the data behind its departures, for its card's credits. */
  datasets: string[];
  /**
   * A station's train line alerts at the shown time (those naming its platforms: service changes,
   * elevators, escalators, entrances, fares), service changes first. Empty for a bus stop or exchange.
   */
  alerts: ServiceAlert[];
  /** A bus stop's number on its sign (GTFS stop_code), where the plan has it. */
  code?: string | undefined;
  /**
   * A stop's numbers in every loaded feed that serves it (docs/DESIGN.md#shared-stops), its own
   * feed's first, each with who runs that feed ("BC Transit"); one number the feeds share is listed
   * once. Empty for a station or exchange.
   */
  codes: { code: string; agency: string | undefined }[];
  /** A stop's ID in the registry (docs/DESIGN.md#feature-ids), from its feed's places file. */
  feature?: string | undefined;
  /** A stop's platform or bay (`PlanStop.platform`), where the plan has one. */
  platform?: string | undefined;
  /**
   * The zone its clock times are shown in: the stop's own (`PlanStop.timezone`; a station's or
   * exchange's first stop's), else its feed's (packages/transit-map/README.md#time-zones).
   */
  timezone: string;
  /**
   * A station's or exchange's bus bays, by number, its own feed's first: each has its own stop card
   * (in its feed: another feed's bays at the same place are on the card too).
   */
  bays: { id: string; feed: string; label: string }[];
  /** The station or exchange a bay belongs to. */
  partOf?:
    | { kind: "station" | "exchange"; feed: string; id: string; name: string }
    | undefined;
  /** Groups running the same way from here, to where they split ("R5 or 14, to Renfrew St"). */
  shared: {
    routes: PlanRoute[];
    /** Platforms its trips leave from, where known. */
    platforms: string[];
    /** The groups it combines, as `${routeId}|${headsign}` (src/keys.ts). */
    groups: string[];
    to: string;
    frequency: Frequency | undefined;
    /** The combined route it's part of, from where its routes come together (buses only, for now). */
    segment: Place | undefined;
    /** For a stretch that carries on past a wider one's split, that one (an index into `shared`). */
    within: number | undefined;
  }[];
}

/**
 * One of the things a map tap could have meant, offered in a menu when there are several
 * (packages/transit-map/README.md#tap-menu): a vehicle, or a station, exchange, stop or route line.
 */
export type PickChoice =
  | {
      kind: "vehicle";
      /** Its id across feeds (src/keys.ts → vehicleId). */
      id: string;
      vehicle: VehicleState;
      route: PlanRoute | undefined;
    }
  | {
      kind: "place";
      place: Place;
      /** "Commercial-Broadway", "Eastbound E Hastings St @ Main St", "99 B-Line". */
      name: string;
      /** A bus stop's number on its sign. */
      code?: string | undefined;
      /** A route line's route. */
      route?: PlanRoute | undefined;
    };

/** The menu a tap near several things opens, at the tap (viewport px). */
export interface PickMenu {
  x: number;
  y: number;
  choices: PickChoice[];
}

/** A station, exchange, stop or route as a menu choice, or undefined if the shown feed hasn't it. */
export function placeChoice(
  pp: PreparedPlan,
  place: Place,
): PickChoice | undefined {
  const { plan } = pp;
  if (place.kind === "shared") return undefined;
  if (place.kind === "route") {
    const route = pp.routes.get(place.id);
    return route && { kind: "place", place, name: route.label, route };
  }
  if (place.kind === "station") {
    const s = plan.stations.find((x) => x.id === place.id);
    return s && { kind: "place", place, name: s.name };
  }
  if (place.kind === "exchange") {
    const h = hubsOf(plan).find((x) => x.id === place.id);
    return h && { kind: "place", place, name: h.name };
  }
  const stop = pp.stopById.get(place.id);
  return stop && { kind: "place", place, name: stop.name, code: stop.code };
}

/** Station and stop cards list departures this far ahead of the shown time. */
const DEPARTURES_AHEAD_MS = 2 * 3600_000;
/** …showing this many per route and destination. */
const DEPARTURES_PER_GROUP = 3;

/** What a card's snapshot is computed from, besides the place. */
export interface PlaceContext {
  /** The place's feed's plan. */
  pp: PreparedPlan;
  /** The shown instant (epoch ms). */
  t: number;
  /** Every vehicle computed for t (every feed's), and whether one is drawn (its route shown, and not a hidden estimate). */
  vehicles: VehicleState[];
  drawn: (v: VehicleState) => boolean;
  /** The real-time corrections the vehicles use, per service date. */
  corrections: (date: ServiceDate) => ScheduleCorrections | undefined;
  /** The datasets behind routes (each with whether real-time data is shown for it), for credits. */
  datasetsOf: (routes: Iterable<[PlanRoute | undefined, boolean]>) => string[];
  /** A combined route's segment and whether a vehicle is on it, for its card. */
  segment: (p: Place) => SegmentContext | undefined;
  /** The place's feed's alerts at t: a train line's that change how it runs, and those naming any of some stops. */
  lineAlerts: (routeKey: string) => ServiceAlert[];
  stopAlerts: (stopIds: ReadonlySet<string>) => ServiceAlert[];
  /**
   * Other loaded feeds' stops in this station or exchange (the registry puts them in it): their
   * departures, routes and bays join its card (packages/transit-map/README.md#feeds). For a stop,
   * the same stop in other feeds (docs/DESIGN.md#shared-stops) and its twins in its own
   * (docs/DESIGN.md#twin-stops): their departures, routes and stop numbers join its card.
   */
  foreign?: ForeignBays[] | undefined;
  /** For a stop in no station or exchange of its own feed's: another feed's that the registry puts it in. */
  foreignParent?: PlaceSnapshot["partOf"];
}

/**
 * Another feed's stops in a station or exchange, or a stop's copies (another feed's, or its twins),
 * with what their departures are worked out from.
 */
export interface ForeignBays {
  pp: PreparedPlan;
  /** Its stop ids. */
  stops: string[];
  /** The real-time corrections its vehicles use, per service date. */
  corrections: (date: ServiceDate) => ScheduleCorrections | undefined;
}

/** What a combined route's card is worked out from (the engine keeps it per plan). */
export interface SegmentContext {
  routes: string[];
  /** Its departures from its start, as frequency sources. */
  sources: Starts[];
  onSegment: (v: VehicleState) => boolean;
}

/** Where a station, exchange or stop is ([lon, lat]), for its highlight and "Centre on map". */
export function placeLocation(
  pp: PreparedPlan,
  p: Place,
): [number, number] | undefined {
  const { plan } = pp;
  if (p.kind === "route" || p.kind === "shared") return undefined;
  const at =
    p.kind === "station" ? plan.stations.find((s) => s.id === p.id)
    : p.kind === "exchange" ? hubsOf(plan).find((h) => h.id === p.id)
    : pp.stopById.get(p.id);
  return at ? [at.lon, at.lat] : undefined;
}

const firstTicks = new WeakMap<ServicePlan, Map<string, BusStopTick>>();
/**
 * Where the map rings a place (setSelectedPlace): a bus stop with a tick at its first tick (the one
 * its label is beside), else where it is (`placeLocation`).
 */
export function placeMarker(
  pp: PreparedPlan,
  p: Place,
): SelectedMarker | undefined {
  if (p.kind === "stop") {
    let ticks = firstTicks.get(pp.plan);
    if (!ticks) {
      ticks = new Map();
      for (const t of busStopTicks(pp.plan))
        if (!ticks.has(t.stop)) ticks.set(t.stop, t);
      firstTicks.set(pp.plan, ticks);
    }
    const tick = ticks.get(p.id);
    if (tick) return { at: [tick.lon, tick.lat], tickBearing: tick.bearing };
  }
  const at = placeLocation(pp, p);
  return at && { at };
}

/** A place's card at ctx.t, or undefined if the shown feed doesn't have it. */
export function placeSnapshot(
  p: Place,
  ctx: PlaceContext,
): PlaceSnapshot | RouteSnapshot | SharedSnapshot | undefined {
  const { pp, t } = ctx;
  if (p.kind === "shared") return sharedSnapshot(p, ctx);
  if (p.kind === "route") {
    const route = pp.routes.get(p.id);
    if (!route) return undefined;
    const tz = pp.plan.timezone;
    const date = displayServiceDate(t, tz);
    // Whole seconds, so the value only changes when a trip enters or leaves the hour.
    const sec = Math.floor((t - serviceDayStart(date, tz)) / 1000);
    const mine = ctx.vehicles.filter(
      (v) => v.feed === p.feed && v.routeKey === p.id,
    );
    return {
      kind: "route",
      feed: p.feed,
      id: p.id,
      route,
      nextHour: routeFrequency(pp, p.id, date, sec, 3600),
      speed: routeSpeed(pp, p.id, date, sec, 3600),
      vehicles: mine.length,
      live: mine.filter((v) => v.provenance !== "estimated").length,
      alerts: ctx.lineAlerts(p.id),
      datasets: ctx.datasetsOf([
        [route, mine.some((v) => v.provenance !== "estimated")],
      ]),
    };
  }
  const { plan } = pp;
  const hubs = hubsOf(plan);
  // A station's bus bays, or the exchange itself.
  const hub =
    p.kind === "station" ? hubs.find((h) => h.station === p.id)
    : p.kind === "exchange" ? hubs.find((h) => h.id === p.id)
    : undefined;
  const where =
    p.kind === "station" ? plan.stations.find((s) => s.id === p.id)
    : p.kind === "exchange" ? hub
    : pp.stopById.get(p.id);
  if (!where) return undefined;
  const stopIds =
    p.kind === "exchange" ? new Set(hub!.bays) : stopsOf(plan, p.id, hub?.bays);
  const parent =
    p.kind === "stop" ? hubs.find((h) => h.bays.includes(p.id)) : undefined;
  // Its own feed's rows, then any other feed's stops here (a station the 66 stops beside).
  const here = [p, ...(parent ? [parentPlace(plan.feed, parent)] : [])];
  const own = departureRows(pp, stopIds, ctx, ctx.corrections, (q) =>
    here.some((h) => h.kind === q.kind && h.id === q.id && h.feed === q.feed),
  );
  const foreign = (ctx.foreign ?? []).map((f) => {
    const stops = new Set(f.stops);
    return {
      f,
      rows: departureRows(f.pp, stops, ctx, f.corrections, (q) =>
        q.kind === "stop" && q.feed === f.pp.plan.feed ?
          stops.has(q.id)
        : q.kind === p.kind && q.id === p.id && q.feed === p.feed,
      ),
    };
  });
  const routeKeys =
    p.kind === "station" || p.kind === "exchange" ?
      [
        ...new Set([
          ...(where as { routes: string[] }).routes,
          ...(hub?.routes ?? []),
        ]),
      ]
    : routesAt(plan, new Set([p.id]));
  // Once each: a stop's twins can share a route.
  const routes = [
    ...new Set([
      ...routeKeys.flatMap((k) => pp.routes.get(k) ?? []),
      ...foreign.flatMap(({ f }) =>
        routesAt(f.pp.plan, new Set(f.stops)).flatMap(
          (k) => f.pp.routes.get(k) ?? [],
        ),
      ),
    ]),
  ];
  const bayStop = (fpp: PreparedPlan, id: string) =>
    fpp.stopById.get(id) ?? { name: id };
  // A bay is listed once, however many feeds serve it: by its feature, where the registry has one.
  const listed = new Set<string>();
  const once = (fpp: PreparedPlan, id: string) => {
    const k = stopFeatures(fpp.plan)?.idOf.get(id) ?? `${fpp.plan.feed}:${id}`;
    if (listed.has(k)) return false;
    listed.add(k);
    return true;
  };
  const codes: PlaceSnapshot["codes"] = [];
  if (p.kind === "stop")
    for (const [fpp, ids] of [
      [pp, [p.id]] as const,
      ...foreign.map(({ f }) => [f.pp, f.stops] as const),
    ])
      for (const id of ids) {
        const code = fpp.stopById.get(id)?.code;
        const agency = fpp.plan.agency;
        if (
          code !== undefined
          && !codes.some((c) => c.code === code && c.agency === agency)
        )
          codes.push({ code, agency });
      }
  const all = [own, ...foreign.map((x) => x.rows)];
  // Each feed's shared stretches, their `within` pointing into the list as a whole.
  let offset = 0;
  const shared = all.flatMap((r) => {
    const out = r.shared.map((x) => ({
      ...x,
      within: x.within === undefined ? undefined : x.within + offset,
    }));
    offset += out.length;
    return out;
  });
  return {
    ...p,
    kind: p.kind,
    name: where.name,
    code: "code" in where ? where.code : undefined,
    platform: "platform" in where ? where.platform : undefined,
    timezone:
      pp.stopById.get([...stopIds][0] ?? p.id)?.timezone ?? plan.timezone,
    codes,
    feature:
      p.kind === "stop" ? stopFeatures(pp.plan)?.idOf.get(p.id) : undefined,
    bays: [
      ...(hub?.bays ?? [])
        .filter((id) => once(pp, id))
        .map((id) => ({
          id,
          feed: plan.feed,
          label: bayLabel(bayStop(pp, id)),
        })),
      // Another feed's copies of a stop are the stop itself, not bays.
      ...(p.kind === "stop" ? [] : foreign).flatMap(({ f }) =>
        [...f.stops]
          .sort((a, b) => byBay(f.pp.stopById.get(a)!, f.pp.stopById.get(b)!))
          .filter((id) => once(f.pp, id))
          .map((id) => ({
            id,
            feed: f.pp.plan.feed,
            label: bayLabel(bayStop(f.pp, id)),
          })),
      ),
    ],
    partOf:
      parent ?
        parent.station ?
          {
            kind: "station",
            feed: plan.feed,
            id: parent.station,
            name:
              plan.stations.find((s) => s.id === parent.station)?.name
              ?? parent.name,
          }
        : {
            kind: "exchange",
            feed: plan.feed,
            id: parent.id,
            name: parent.name,
          }
      : ctx.foreignParent,
    lon: where.lon,
    lat: where.lat,
    routes,
    // Its platforms: alerts name those, never the station.
    alerts: p.kind === "station" ? ctx.stopAlerts(stopsOf(plan, p.id)) : [],
    datasets: ctx.datasetsOf([
      ...routes.map((r): [PlanRoute | undefined, boolean] => [r, false]),
      ...all.flatMap((r) => r.datasets),
    ]),
    groups: all
      .flatMap((r) => r.groups)
      .sort((a, b) =>
        compareGroups(
          { platforms: a.platforms, routeKey: a.route.key },
          { platforms: b.platforms, routeKey: b.route.key },
        ),
      ),
    shared,
  };
}

/** The routes whose patterns stop at any of these stops (by id). */
function routesAt(plan: ServicePlan, stops: ReadonlySet<string>): string[] {
  return [
    ...new Set(
      plan.patterns
        .filter((pt) => pt.stops.some((i) => stops.has(plan.stops[i]!.id)))
        .map((pt) => pt.route),
    ),
  ];
}

/**
 * One feed's rows on a card: its departures from some of its stops after ctx.t, grouped by route
 * and destination, with their shared stretches, and the datasets behind them. `isHere` says whether
 * a place is the card's own (a trip ending there has no "View destination").
 */
function departureRows(
  pp: PreparedPlan,
  stopIds: Set<string>,
  ctx: PlaceContext,
  corrections: (date: ServiceDate) => ScheduleCorrections | undefined,
  isHere: (p: Place) => boolean,
): {
  groups: PlaceGroup[];
  shared: PlaceSnapshot["shared"];
  datasets: [PlanRoute | undefined, boolean][];
} {
  const { plan } = pp;
  const { t } = ctx;
  const hubs = hubsOf(plan);
  const date = displayServiceDate(t, plan.timezone);
  const deps = departuresAt(
    pp,
    stopIds,
    t,
    t + DEPARTURES_AHEAD_MS,
    [addDays(date, -1), date],
    corrections,
  );
  const groups = groupDepartures(deps);
  // Departures' routes are the plan's; a places file's hub may name one this version hasn't.
  const routeOf = (k: string): PlanRoute => pp.routes.get(k)!;
  // Vehicles on the map by the trip they're running, for "View bus" on a departure.
  const drawn = new Map(
    ctx.vehicles
      .filter((v) => v.feed === plan.feed && ctx.drawn(v))
      .map((v) => [`${v.serviceDate}|${v.tripId}`, vehicleId(v)]),
  );
  // A trip's last stop as a card: its station, its exchange (or station's bays), or the stop.
  const terminusOf = (d: Departure): PlaceGroup["terminus"] => {
    const stops = plan.patterns[d.pattern]!.stops;
    const stop = plan.stops[stops[stops.length - 1]!]!;
    const hub = hubs.find((h) => h.bays.includes(stop.id));
    const station = stationOfStop(plan)(stop.id);
    const place: Place =
      station !== undefined ? { kind: "station", feed: plan.feed, id: station }
      : hub ? parentPlace(plan.feed, hub)
      : { kind: "stop", feed: plan.feed, id: stop.id };
    return isHere(place) ? undefined : (
        {
          place,
          // A street stop in full ("Boundary Rd @ Lougheed Hwy"): its cross street alone is no name.
          name:
            place.kind === "stop" ?
              stop.name.replace(/^(North|South|East|West)bound\s+/i, "")
            : placeName(plan, stop.id),
        }
      );
  };
  const key = (routeKey: string, headsign: string) =>
    `${feedKey(plan.feed, routeKey)}|${headsign}`;
  return {
    groups: groups.map((g) => ({
      route: routeOf(g.routeKey),
      headsign: g.headsign,
      platforms: g.platforms,
      departures: g.departures.slice(0, DEPARTURES_PER_GROUP),
      frequency: departureFrequency(g.departures, t),
      stopIds: [...new Set(g.departures.map((d) => d.stopId))],
      vehicle: (() => {
        const next = g.departures.find((d) => !d.cancelled);
        return next && drawn.get(`${next.serviceDate}|${next.tripId}`);
      })(),
      terminus: terminusOf(
        g.departures.find((d) => !d.cancelled) ?? g.departures[0]!,
      ),
    })),
    shared: sharedStretches(plan, groups, placeOfStop(plan)).map((s) => {
      const routes = [...new Set(s.groups.map((g) => g.routeKey))].map(routeOf);
      return {
        routes,
        platforms: [...new Set(s.groups.flatMap((g) => g.platforms))].sort(),
        groups: s.groups.map((g) => key(g.routeKey, g.headsign)),
        to: placeName(plan, s.toStopId),
        frequency: departureFrequency(s.departures, t),
        segment: sharedSegmentOf(plan, s),
        within: s.within,
      };
    }),
    datasets: groups.map((g): [PlanRoute | undefined, boolean] => [
      routeOf(g.routeKey),
      g.departures.some((d) => d.source !== "schedule"),
    ]),
  };
}

/**
 * A shared stretch's combined route: from where its routes came together, comparing stops by their
 * station or exchange (`placeOfStop`), to where they split.
 */
function sharedSegmentOf(
  plan: ServicePlan,
  s: SharedStretch,
): Place | undefined {
  const placeOf = placeOfStop(plan);
  const from = sharedStart(
    plan,
    s.groups.map((g) => ({
      pattern: g.departures[0]!.pattern,
      index: g.departures[0]!.index,
    })),
    placeOf,
  );
  const end = placeOf(s.toStopId);
  const to = plan.stations.some((x) => x.id === end) ? end : s.toStopId;
  return placeOf(from) === end ? undefined : sharedPlace(plan.feed, from, to);
}

/** A combined route's card at ctx.t (`SharedSnapshot`). */
function sharedSnapshot(p: Place, ctx: PlaceContext): SharedSnapshot {
  const { pp, t } = ctx;
  const { plan } = pp;
  const [from, to] = p.id.split(">") as [string, string];
  const seg = ctx.segment(p);
  const routes = (seg?.routes ?? []).flatMap((k) => pp.routes.get(k) ?? []);
  const date = displayServiceDate(t, plan.timezone);
  const sec = Math.floor((t - serviceDayStart(date, plan.timezone)) / 1000);
  // Real positions on it, for the credits.
  const live =
    seg ?
      ctx.vehicles.filter(
        (v) => v.provenance !== "estimated" && seg.onSegment(v),
      )
    : [];
  // A station, an exchange (by one of its bays), or a stop's cross street.
  const name = (key: string) =>
    plan.stations.find((s) => s.id === key)?.name.replace(/\s+Station$/i, "")
    ?? hubsOf(plan).find((h) => !h.station && h.bays.includes(key))?.name
    ?? placeName(plan, key);
  return {
    kind: "shared",
    feed: p.feed,
    id: p.id,
    routes,
    from: name(from),
    to: name(to),
    nextHour:
      seg && segmentFrequency(pp.servicesOn, seg.sources, date, sec, 3600),
    datasets: ctx.datasetsOf(
      routes.map((r): [PlanRoute, boolean] => [
        r,
        live.some((v) => v.routeKey === r.key),
      ]),
    ),
  };
}

/**
 * The card for a stop a vehicle calls at: its station for a platform; with `grouped`, also its
 * station or exchange for a bus bay (as a rider names where a trip starts, plan/display.ts →
 * placeName); else the stop's own.
 */
export function stopCard(
  pp: PreparedPlan,
  stopId: string,
  grouped: boolean,
): Place {
  const { plan } = pp;
  const feed = plan.feed;
  const station = stationOfStop(plan)(stopId);
  if (station !== undefined) return { kind: "station", feed, id: station };
  const hub = grouped && hubsOf(plan).find((h) => h.bays.includes(stopId));
  return hub ? parentPlace(feed, hub) : { kind: "stop", feed, id: stopId };
}

/** The card for a station's bus bays or an exchange. */
function parentPlace(feed: string, hub: BusHub): Place {
  return hub.station ?
      { kind: "station", feed, id: hub.station }
    : { kind: "exchange", feed, id: hub.id };
}
