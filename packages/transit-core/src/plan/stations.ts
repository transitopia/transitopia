// Stations from GTFS stops (docs/DESIGN.md#relationships-between-features): a station's name from its
// parent stop's, and same-named stations close together shown as one (Waterfront's SkyTrain, West
// Coast Express and SeaBus stops). Used by the plan build and by feature reconciliation, which
// proposes the same groups.

import { distM } from "../geo.ts";
import type { PlanStation, ServicePlan } from "./types.ts";

/** Same-named stations closer than this are one station (m). */
export const STATION_MERGE_M = 400;

/** A feed's rewrite of its stop names before the generic one (feed.json → stationNames). */
export interface StationNameRule {
  /** A regular expression (no flags). */
  match: string;
  /** Its replacement ($1 for a group). */
  replace: string;
}

/**
 * A station's name from a GTFS stop name: "Waterfront Station", "Waterfront Station @ West Coast
 * Express" → "Waterfront". A feed's `rules` apply first, in order, so platforms named by direction
 * group into one station (Calgary's "NB Anderson CTrain Station" and "SB Anderson CTrain Station").
 */
export function stationName(
  stopName: string,
  rules: readonly StationNameRule[] = [],
): string {
  let name = stopName;
  for (const r of rules) name = name.replace(new RegExp(r.match), r.replace);
  return name
    .trim()
    .replace(/\s+Station\b.*$/, "")
    .replace(/\s+@.*$/, "");
}

/**
 * Stations grouped by name and distance, in the order given: each joins the first group of the same
 * name whose first member is within STATION_MERGE_M, so a group's first member is its position.
 */
export function groupStations<
  T extends { name: string; lon: number; lat: number },
>(stations: readonly T[]): T[][] {
  const groups: T[][] = [];
  for (const s of stations) {
    const g = groups.find(
      ([m]) =>
        m!.name === s.name
        && distM([m!.lon, m!.lat], [s.lon, s.lat]) < STATION_MERGE_M,
    );
    if (g) g.push(s);
    else groups.push([s]);
  }
  return groups;
}

/**
 * The station each stop is at, by index into `plan.stops`, as a key: its GTFS parent station, else the
 * plan station that groups it (PlanStation.stops), else its name without " @ …". Platforms of one
 * station share a key, which is how run inference and platform mapping tell where a train can turn.
 */
export function stationKeys(
  plan: Pick<ServicePlan, "stops" | "stations">,
): (si: number) => string {
  const grouped = new Map<string, string>();
  for (const st of plan.stations)
    for (const id of st.stops ?? []) grouped.set(id, st.id);
  return (si) => {
    const s = plan.stops[si]!;
    return s.parent ?? grouped.get(s.id) ?? s.name.replace(/\s*@.*$/, "");
  };
}

const stationCache = new WeakMap<readonly PlanStation[], Map<string, string>>();

/**
 * The plan station a stop is a platform of, by stop id, if any: its GTFS parent when that's a plan
 * station, else the station that lists it (PlanStation.stops: platforms without a parent, such as
 * Calgary's NB and SB platforms). A merged station's id is one of its platforms', so a platform
 * can be its own station.
 */
export function stationOfStop(
  plan: Pick<ServicePlan, "stops" | "stations">,
): (stopId: string) => string | undefined {
  let byStop = stationCache.get(plan.stations);
  if (!byStop) {
    byStop = new Map();
    const ids = new Set(plan.stations.map((s) => s.id));
    for (const s of plan.stops)
      if (s.parent && ids.has(s.parent)) byStop.set(s.id, s.parent);
    for (const st of plan.stations)
      for (const id of st.stops ?? []) byStop.set(id, st.id);
    stationCache.set(plan.stations, byStop);
  }
  const m = byStop;
  return (id) => m.get(id);
}
