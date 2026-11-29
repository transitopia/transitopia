// One service date's whole timetable, every route (unlike plan.json, which has only the routes we
// draw), read from a feed's archived GTFS zips in var/raw/gtfs/<feed>/. For observed stop times and statistics,
// which cover every bus route (docs/DESIGN.md#retention-and-statistics).

import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { readCsv, readCsvAll } from "./gtfs-zip.ts";
import { feedPaths } from "./paths.ts";
import { activeServices } from "@transitopia/transit-core/gtfs/calendar.ts";
import {
  parseGtfsTime,
  serviceDate,
  type ServiceDate,
} from "@transitopia/transit-core/time.ts";
import type { LonLat } from "@transitopia/transit-core/geo.ts";

export interface FeedZip {
  /** The version's directory name (versionDir of its feed_version). */
  version: string;
  /** Inclusive. */
  start: ServiceDate;
  end: ServiceDate;
  path: string;
}

/** A feed's archived versions, newest first (by start date, then version). */
export async function archivedFeeds(
  feed: string,
  dir = feedPaths(feed).raw,
): Promise<FeedZip[]> {
  if (!existsSync(dir)) return [];
  const out: FeedZip[] = [];
  for (const v of await readdir(dir)) {
    const path = join(dir, v, "google_transit.zip");
    if (!existsSync(path)) continue;
    const [info] = await readCsvAll(path, "feed_info.txt");
    if (!info?.feed_start_date || !info.feed_end_date) continue;
    out.push({
      version: v,
      start: serviceDate(info.feed_start_date),
      end: serviceDate(info.feed_end_date),
      path,
    });
  }
  return out.sort((a, b) =>
    a.start !== b.start ?
      a.start < b.start ?
        1
      : -1
    : a.version < b.version ? 1
    : -1,
  );
}

/** A feed's newest archived version covering a service date (YYYYMMDD). */
export async function feedZipFor(
  feed: string,
  date: ServiceDate,
  dir = feedPaths(feed).raw,
): Promise<FeedZip | undefined> {
  return (await archivedFeeds(feed, dir)).find(
    (f) => f.start <= date && date <= f.end,
  );
}

/**
 * Where each stop is, by GTFS stop_id, in the feed's versions still in service on or after `from`
 * (the newest version's position wins): what real-time fixes from then on can report.
 */
export async function stopPositions(
  feed: string,
  from: ServiceDate,
  dir = feedPaths(feed).raw,
): Promise<Map<string, LonLat>> {
  const out = new Map<string, LonLat>();
  const zips = (await archivedFeeds(feed, dir)).filter((f) => f.end >= from);
  for (const z of zips.reverse())
    for await (const r of readCsv(z.path, "stops.txt"))
      out.set(r.stop_id!, [Number(r.stop_lon), Number(r.stop_lat)]);
  return out;
}

/**
 * GTFS trip_id → route_id on the service dates given (the version each runs on: feedZipFor, the
 * later date's winning): for real-time vehicles that name only their trip.
 */
export async function tripRoutes(
  feed: string,
  dates: readonly ServiceDate[],
  dir = feedPaths(feed).raw,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const zips = new Map<string, FeedZip>();
  for (const d of dates) {
    const z = await feedZipFor(feed, d, dir);
    if (!z) continue;
    zips.delete(z.path);
    zips.set(z.path, z);
  }
  for (const z of zips.values())
    for await (const r of readCsv(z.path, "trips.txt"))
      if (r.trip_id && r.route_id) out.set(r.trip_id, r.route_id);
  return out;
}

/** The service_ids running on each date given, from a zip's calendar.txt and calendar_dates.txt. */
async function servicesOn(
  zip: string,
  dates: readonly ServiceDate[],
): Promise<Map<ServiceDate, Set<string>>> {
  const calendar = (await readCsvAll(zip, "calendar.txt")).map((r) => ({
    serviceId: r.service_id!,
    days: [
      "monday",
      "tuesday",
      "wednesday",
      "thursday",
      "friday",
      "saturday",
      "sunday",
    ].map((d) => r[d] === "1"),
    start: serviceDate(r.start_date!),
    end: serviceDate(r.end_date!),
  }));
  const exceptions = (await readCsvAll(zip, "calendar_dates.txt"))
    .filter((r) => r.date && (dates as readonly string[]).includes(r.date))
    .map((r) => ({
      serviceId: r.service_id!,
      date: serviceDate(r.date!),
      type: (r.exception_type === "1" ? 1 : 2) as 1 | 2,
    }));
  return new Map(
    dates.map((d) => [d, activeServices({ calendar, exceptions }, d)]),
  );
}

/** A trip's scheduled stop times: stop_sequence and seconds since the service day's start, by sequence. */
export interface TripStopTimes {
  seq: Int32Array;
  /** Arrival (departure where there's none). */
  s: Int32Array;
}

/**
 * Each service date's trips' scheduled stop times (the version each date runs on: feedZipFor), for
 * real-time feeds that predict times rather than delays. A trip running on several dates shares one
 * entry.
 */
export async function scheduledStopTimes(
  feed: string,
  dates: readonly ServiceDate[],
  dir = feedPaths(feed).raw,
): Promise<Map<ServiceDate, Map<string, TripStopTimes>>> {
  const out = new Map<ServiceDate, Map<string, TripStopTimes>>();
  const byZip = new Map<string, { zip: FeedZip; dates: ServiceDate[] }>();
  for (const d of dates) {
    out.set(d, new Map());
    const z = await feedZipFor(feed, d, dir);
    if (!z) continue;
    let e = byZip.get(z.path);
    if (!e) byZip.set(z.path, (e = { zip: z, dates: [] }));
    e.dates.push(d);
  }
  for (const { zip, dates: ds } of byZip.values()) {
    const services = await servicesOn(zip.path, ds);
    // trip_id → the dates it runs on.
    const tripDates = new Map<string, ServiceDate[]>();
    for await (const r of readCsv(zip.path, "trips.txt")) {
      const on = ds.filter((d) => services.get(d)!.has(r.service_id!));
      if (on.length && r.trip_id) tripDates.set(r.trip_id, on);
    }
    const rows = new Map<string, [number, number][]>();
    for await (const r of readCsv(zip.path, "stop_times.txt")) {
      if (!tripDates.has(r.trip_id!)) continue;
      const time = r.arrival_time || r.departure_time;
      if (!time) continue;
      let l = rows.get(r.trip_id!);
      if (!l) rows.set(r.trip_id!, (l = []));
      l.push([Number(r.stop_sequence), parseGtfsTime(time)]);
    }
    for (const [trip, l] of rows) {
      l.sort((a, b) => a[0] - b[0]);
      const t: TripStopTimes = {
        seq: Int32Array.from(l, (x) => x[0]),
        s: Int32Array.from(l, (x) => x[1]),
      };
      for (const d of tripDates.get(trip)!) out.get(d)!.set(trip, t);
    }
  }
  return out;
}

export interface DayTrip {
  tripId: string;
  routeId: string;
  routeShortName: string;
  routeType: number;
  directionId: number;
  shapeId: string;
  stops: {
    seq: number;
    stopId: string;
    lon: number;
    lat: number;
    /** Departure, seconds since the service day's start. */
    schedS: number;
    timepoint: boolean;
  }[];
}

export interface DayTimetable {
  feedVersion: string;
  trips: Map<string, DayTrip>;
  shapes: Map<string, LonLat[]>;
}

/** Everything running on a service date (YYYYMMDD) in `feed`. */
export async function loadDayTimetable(
  feed: FeedZip,
  date: ServiceDate,
): Promise<DayTimetable> {
  const zip = feed.path;
  const services = await servicesOn(zip, [date]).then((m) => m.get(date)!);
  const routes = new Map<string, { shortName: string; type: number }>();
  for await (const r of readCsv(zip, "routes.txt"))
    routes.set(r.route_id!, {
      shortName: r.route_short_name || r.route_long_name || r.route_id!,
      type: Number(r.route_type ?? 3),
    });
  const trips = new Map<string, DayTrip>();
  for await (const r of readCsv(zip, "trips.txt")) {
    if (!services.has(r.service_id!)) continue;
    const route = routes.get(r.route_id!);
    trips.set(r.trip_id!, {
      tripId: r.trip_id!,
      routeId: r.route_id!,
      routeShortName: route?.shortName ?? r.route_id!,
      routeType: route?.type ?? 3,
      directionId: Number(r.direction_id ?? 0),
      shapeId: r.shape_id ?? "",
      stops: [],
    });
  }
  const stopCoords = new Map<string, LonLat>();
  for await (const r of readCsv(zip, "stops.txt"))
    stopCoords.set(r.stop_id!, [Number(r.stop_lon), Number(r.stop_lat)]);
  for await (const r of readCsv(zip, "stop_times.txt")) {
    const trip = trips.get(r.trip_id!);
    if (!trip) continue;
    const c = stopCoords.get(r.stop_id!);
    if (!c) continue;
    const time = r.departure_time || r.arrival_time;
    if (!time) continue;
    trip.stops.push({
      seq: Number(r.stop_sequence),
      stopId: r.stop_id!,
      lon: c[0],
      lat: c[1],
      schedS: parseGtfsTime(time),
      // GTFS: timepoint 1 = exact, 0 = approximate; absent means exact.
      timepoint: r.timepoint !== "0",
    });
  }
  const usedShapes = new Set<string>();
  for (const t of trips.values()) {
    t.stops.sort((a, b) => a.seq - b.seq);
    if (t.shapeId) usedShapes.add(t.shapeId);
  }
  const points = new Map<string, [number, number, number][]>();
  for await (const r of readCsv(zip, "shapes.txt")) {
    if (!usedShapes.has(r.shape_id!)) continue;
    let l = points.get(r.shape_id!);
    if (!l) points.set(r.shape_id!, (l = []));
    l.push([
      Number(r.shape_pt_sequence),
      Number(r.shape_pt_lon),
      Number(r.shape_pt_lat),
    ]);
  }
  const shapes = new Map<string, LonLat[]>();
  for (const [id, l] of points)
    shapes.set(
      id,
      l.sort((a, b) => a[0] - b[0]).map(([, lon, lat]) => [lon, lat]),
    );
  return { feedVersion: feed.version, trips, shapes };
}
