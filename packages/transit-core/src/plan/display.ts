// How a feed's identifiers are shown to riders (docs/DESIGN.md#feeds-operators-and-rail-networks). Each agency
// shapes its trip ids and feed versions differently, so a feed says how to shorten them
// (config/feeds/<feed>/feed.json → display: a regex whose first group is the short form), and the plan
// carries that (ServicePlan.agency, feedLabel, tripIdPattern). Internally the full ids are kept.

import { stationOfStop } from "./stations.ts";
import { busStopLabel } from "./bus-stops.ts";
import { baseName, isBay } from "./exchanges.ts";
import { STOP_NO_PICKUP, type PlanPattern, type ServicePlan } from "./types.ts";

/** The first group of `pattern` in `id`, or the whole id when there's no pattern or no match. */
export function shortId(pattern: string | undefined, id: string): string {
  if (!pattern) return id;
  return new RegExp(pattern).exec(id)?.[1] || id;
}

/** "TransLink timetable (26SEP_20260925)", "BC Transit timetable (202610140)". */
export function timetableLabel(
  plan: Pick<ServicePlan, "agency" | "feedLabel" | "feedVersion">,
): string {
  const version = plan.feedLabel ?? plan.feedVersion;
  return plan.agency ?
      `${plan.agency} timetable (${version})`
    : `timetable ${version}`;
}

/**
 * The stop where riders can first board a pattern's trips (index into its stops): trips may start
 * at a layover nobody boards at ("Newton Exchange @ Layover").
 */
export function firstBoarding(pattern: PlanPattern): number {
  const i = pattern.stops.findIndex(
    (_, k) => !((pattern.access?.[k] ?? 0) & STOP_NO_PICKUP),
  );
  return i < 0 ? 0 : i;
}

/**
 * A stop as a rider would name it: its station ("Waterfront"), its exchange ("Langford Exchange",
 * from TransLink's "… @ Bay 7" and BC Transit's "… Exch Bay D" alike), or for a street stop its
 * cross street (TransLink's "Westbound W Broadway @ Alma St" → "Alma St", BC Transit's "Douglas St
 * at Bay St" → "Bay St"; other names stay whole).
 */
export function placeName(
  plan: Pick<ServicePlan, "stops" | "stations">,
  stopIndex: number,
): string {
  const stop = plan.stops[stopIndex]!;
  const stationId = stationOfStop(plan)(stop.id);
  const station =
    stationId !== undefined && plan.stations.find((s) => s.id === stationId);
  const name =
    station ? station.name
    : isBay(stop.name) ? baseName(stop.name)
    : (busStopLabel(stop.name) ?? stop.name.split("@")[0]!.trim());
  return name.replace(/\s+Station$/i, "");
}
