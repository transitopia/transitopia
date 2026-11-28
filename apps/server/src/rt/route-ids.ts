// Which GTFS route a real-time record is on, where the real-time feeds don't name routes as the
// static feed does (packages/transit-core/DESIGN.md#buses): vehicle positions with only a trip_id,
// and trip updates and alerts whose route ids lack the static ids' version suffix (Calgary Transit).

import { shortId } from "@transitopia/transit-core/plan/display.ts";

/**
 * `byStaticId` with each route also under its real-time id (feed.json → realtime.routeId: a
 * regular expression whose first group is that id), for records that name only a route (alerts).
 */
export function withRealtimeIds<T>(
  byStaticId: ReadonlyMap<string, T>,
  pattern: string | undefined,
): Map<string, T> {
  const out = new Map(byStaticId);
  if (pattern)
    for (const [id, v] of byStaticId) {
      const rt = shortId(pattern, id);
      if (!out.has(rt)) out.set(rt, v);
    }
  return out;
}

/**
 * The route id to key a record by: its own when it's a route we know, else its trip's route in the
 * static feed (`tripRoutes`, trip_id → route_id), else its own (an untracked route).
 */
export function resolveRouteId(
  routeId: string | undefined,
  tripId: string | undefined,
  known: ReadonlyMap<string, unknown>,
  tripRoutes: ReadonlyMap<string, string> | undefined,
): string | undefined {
  if (routeId && known.has(routeId)) return routeId;
  return (tripId && tripRoutes?.get(tripId)) || routeId;
}
