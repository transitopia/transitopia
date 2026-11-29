// What a plan's tiles hold (packages/transit-core/DESIGN.md#plan-tiles): every line the map draws for it,
// as GeoJSON features tagged with their tile layer and zooms for tippecanoe. The map styles these
// lines; it doesn't draw any of its own. Bus corridors are numbered as in the plan (their feature
// id), SkyTrain's line pieces as in lines.geojson, and the pieces of the other trains' shapes as
// `shapePieces` numbers them, so the map's feature state finds them; everything else is styled by
// its properties.

import type { Feature, Geometry } from "geojson";
import { cumulativeLengths, sliceLine, type LonLat } from "../geo.ts";
import type { InfraCollection } from "../infra/types.ts";
import type { LineGeometry } from "../infra/line-geometry.ts";
import { routeSections } from "./coverage.ts";
import {
  patternTripCounts,
  type PathStep,
  type PlanCorridor,
  type PlanRoute,
  type ServicePlan,
} from "./types.ts";

/** The tile layers (`source-layer`s) of a plan's tiles. */
export const PLAN_TILE_LAYERS = {
  /** Corridors from CORRIDOR_DETAIL_ZOOM: each carriageway its own line. */
  corridors: "corridors",
  /** Corridors below it: divided roads' carriageways merged into one line. */
  overviewCorridors: "corridors-overview",
  /** Routes along their shapes: buses without corridors, SeaBus, WCE, SkyTrain without track. */
  routes: "routes",
  /** SkyTrain's centrelines, ribbons and tracks (infra/line-geometry.ts), for a feed on a rail network. */
  railLines: "rail-lines",
  /** Track segments drawn on their own: yards, and track under works. */
  railTracks: "rail-tracks",
} as const;

/** Detailed corridors are drawn from this zoom, the overview's below it. */
export const CORRIDOR_DETAIL_ZOOM = 14;
/** A plan's tiles cover these zooms; the map overzooms the last (the engine starts at the first). */
export const PLAN_TILES_MIN_ZOOM = 10;
export const PLAN_TILES_MAX_ZOOM = 14;

/** Draw order of routes along their shapes, by kind. */
const KIND_ORDER: Record<string, number> = { bus: 0, shape: 1, skytrain: 2 };

/** A feature with its tile layer and zooms (tippecanoe's per-feature extension). */
export type TileFeature = Feature<
  Geometry,
  Record<string, string | number | boolean>
> & {
  tippecanoe: { layer: string; minzoom?: number; maxzoom?: number };
};

/** A rail network's SkyTrain track and line geometry (build-infra's tracks.geojson and lines.geojson). */
export interface RailInput {
  tracks: InfraCollection;
  lines: LineGeometry;
}

/**
 * Whether the plan draws its bus routes as corridors: built with them (pipelines), or with their
 * metadata (the browser's plan).
 */
export function drawsCorridors(plan: ServicePlan): boolean {
  return Boolean(
    plan.corridorInfo
    || plan.overviewCorridors?.length
    || plan.corridors?.length,
  );
}

/**
 * Bus routes with their own colour (the 99 and RapidBus: `PlanRoute.brand`), drawn along their
 * corridors in it; a corridor's `brand` is an index into this list.
 */
export function brandedRoutes(plan: ServicePlan): PlanRoute[] {
  return plan.routes.filter((r) => r.kind === "bus" && r.brand);
}

/** The corridors drawn zoomed out (plans without overview corridors draw the detailed ones). */
export function overviewCorridors(plan: ServicePlan): PlanCorridor[] {
  return plan.overviewCorridors ?? plan.corridors ?? [];
}

/** The corridors drawn zoomed in. */
export function detailedCorridors(plan: ServicePlan): PlanCorridor[] {
  return plan.corridors ?? plan.overviewCorridors ?? [];
}

/**
 * Every line of a plan, as its tiles hold them: corridors (ids: their index in the plan), routes
 * along their shapes, and with `rail`, SkyTrain's track instead of its GTFS shapes.
 */
export function planTileFeatures(
  plan: ServicePlan,
  rail?: RailInput,
): TileFeature[] {
  const out: TileFeature[] = [];
  const corridor = (
    cs: PlanCorridor[],
    tippecanoe: TileFeature["tippecanoe"],
  ) =>
    cs.forEach((c, id) =>
      out.push({
        type: "Feature",
        id,
        properties: {},
        geometry: { type: "LineString", coordinates: c.coords },
        tippecanoe,
      }),
    );
  if (drawsCorridors(plan)) {
    corridor(overviewCorridors(plan), {
      layer: PLAN_TILE_LAYERS.overviewCorridors,
      maxzoom: CORRIDOR_DETAIL_ZOOM - 1,
    });
    corridor(detailedCorridors(plan), {
      layer: PLAN_TILE_LAYERS.corridors,
      minzoom: CORRIDOR_DETAIL_ZOOM,
    });
  }
  const skip = new Set(
    rail ?
      plan.routes.filter((r) => r.kind === "skytrain").map((r) => r.key)
    : [],
  );
  out.push(
    ...routeFeatures(plan, skip).map((f): TileFeature => ({
      ...f,
      tippecanoe: { layer: PLAN_TILE_LAYERS.routes },
    })),
  );
  if (rail) out.push(...railFeatures(rail, plan.routes));
  return out;
}

/**
 * A piece of a train's shape, between two of the stops its patterns make there
 * (packages/transit-core/DESIGN.md#plan-tiles): its feature id in the `routes` tile layer, so a
 * combined route can mark the pieces it runs along (as SkyTrain's line pieces).
 */
export interface ShapePiece {
  id: number;
  route: string;
  shape: string;
  /** Where it starts and ends along the shape (m). */
  from: number;
  to: number;
}

/**
 * The pieces of every route drawn along its shape other than buses and ferries (light rail, WCE,
 * SkyTrain without track): each of its shapes cut at every stop of its patterns on that shape, in
 * the order of the plan's patterns. Numbered from the plan's core alone (its patterns' stop
 * distances: not its trips, nor its shapes, which the browser has rounded), so the map numbers them
 * as the tiles did; `lengthOf` (a shape's length, m) only ends the last piece of each.
 */
export function shapePieces(
  plan: Pick<ServicePlan, "routes" | "patterns" | "ferry">,
  lengthOf: (shape: string) => number | undefined,
): ShapePiece[] {
  const kind = new Map(plan.routes.map((r) => [r.key, r.kind]));
  const cuts = new Map<
    string,
    { route: string; shape: string; at: number[] }
  >();
  for (const p of plan.patterns) {
    if (kind.get(p.route) === "bus" || plan.ferry?.route === p.route) continue;
    const key = `${p.route}|${p.shape}`;
    let c = cuts.get(key);
    if (!c) cuts.set(key, (c = { route: p.route, shape: p.shape, at: [] }));
    c.at.push(...p.dist);
  }
  const out: ShapePiece[] = [];
  for (const { route, shape, at } of cuts.values()) {
    const ds = [...new Set([0, ...at.map((d) => Math.max(0, d))])].sort(
      (a, b) => a - b,
    );
    const end = Math.max(lengthOf(shape) ?? 0, ds.at(-1)!);
    for (let i = 0; i < ds.length; i++)
      out.push({
        id: out.length,
        route,
        shape,
        from: ds[i]!,
        to: i + 1 < ds.length ? ds[i + 1]! : end,
      });
  }
  return out;
}

/** Each pattern's path (by its index) over the pieces of its route's shape, as `PathStep`s. */
export function shapePiecePaths(
  plan: Pick<ServicePlan, "patterns">,
  pieces: readonly ShapePiece[],
): Map<number, PathStep[]> {
  const byShape = new Map<string, PathStep[]>();
  for (const x of pieces) {
    const key = `${x.route}|${x.shape}`;
    let l = byShape.get(key);
    if (!l) byShape.set(key, (l = []));
    l.push([x.id, x.from, x.to]);
  }
  const out = new Map<number, PathStep[]>();
  plan.patterns.forEach((p, i) => {
    const steps = byShape.get(`${p.route}|${p.shape}`);
    if (steps) out.set(i, steps);
  });
  return out;
}

/**
 * Routes along their shapes. Buses (only without corridors): split into frequent sections, and
 * limited-service or no-passenger ones (drawn dotted). Ferries: every berth pair, tagged with its
 * pair, so the ones not in use on a day are drawn dotted. Other trains: their `shapePieces`, each
 * with its id.
 */
export function routeFeatures(
  plan: ServicePlan,
  skip: ReadonlySet<string> = new Set(),
): Feature<Geometry, Record<string, string | number | boolean>>[] {
  const features: Feature<
    Geometry,
    Record<string, string | number | boolean>
  >[] = [];
  const seen = new Set<string>();
  const byKey = new Map(plan.routes.map((r) => [r.key, r]));
  const busRoutes = new Set(
    drawsCorridors(plan) ?
      []
    : plan.routes.filter((r) => r.kind === "bus").map((r) => r.key),
  );
  const props = (route: PlanRoute) => ({
    route: route.key,
    kind: route.kind,
    mode: route.mode,
    color: route.color,
    order: KIND_ORDER[route.kind] ?? 0,
  });
  for (const sec of routeSections(plan, busRoutes))
    features.push({
      type: "Feature",
      properties: {
        ...props(byKey.get(sec.route)!),
        limited: sec.limited,
        empty: sec.empty,
      },
      geometry: { type: "LineString", coordinates: sec.coords },
    });
  const trips = patternTripCounts(plan);
  // Shapes a pattern with trips runs along: the others' pieces keep their ids, but aren't drawn.
  const run = new Set(
    plan.patterns
      .filter((p) => trips[p.id])
      .map((p) => `${p.route}|${p.shape}`),
  );
  const cum = new Map<string, Float64Array>();
  const cumOf = (shape: string) => {
    let c = cum.get(shape);
    const coords = plan.shapes[shape];
    if (!c && coords)
      cum.set(shape, (c = cumulativeLengths(coords as LonLat[])));
    return c;
  };
  for (const x of shapePieces(plan, (s) => cumOf(s)?.at(-1))) {
    if (
      x.to <= x.from
      || skip.has(x.route)
      || !run.has(`${x.route}|${x.shape}`)
    )
      continue;
    features.push({
      type: "Feature",
      id: x.id,
      properties: props(byKey.get(x.route)!),
      geometry: {
        type: "LineString",
        coordinates: sliceLine(
          plan.shapes[x.shape] as LonLat[],
          x.from,
          x.to,
          cumOf(x.shape),
        ),
      },
    });
  }
  for (const p of plan.patterns) {
    const route = byKey.get(p.route)!;
    if (plan.ferry?.route !== p.route || skip.has(p.route) || !trips[p.id])
      continue;
    const pairs: [string | undefined, string][] =
      plan.ferry?.route === p.route ?
        Object.entries(plan.ferry.pairs).map(([pair, v]) => [
          pair,
          v.shapes[p.id] ?? p.shape,
        ])
      : [[undefined, p.shape]];
    for (const [pair, shape] of pairs) {
      const key = `${p.route}|${shape}`;
      const coords = plan.shapes[shape];
      if (seen.has(key) || !coords) continue;
      seen.add(key);
      features.push({
        type: "Feature",
        properties: { ...props(route), ...(pair ? { berthPair: pair } : {}) },
        geometry: { type: "LineString", coordinates: coords },
      });
    }
  }
  return features;
}

/**
 * SkyTrain's line geometry and the track segments drawn on their own (yards, works), each in its
 * line's colour (`color`: none for yard track and track no line runs on, which the map draws grey).
 */
function railFeatures(
  rail: RailInput,
  routes: readonly PlanRoute[],
): TileFeature[] {
  const color = new Map(routes.map((r) => [r.key, r.color]));
  const out: TileFeature[] = [];
  // Numbered by their place in lines.geojson, as patterns' paths over them (plan/paths.ts) are.
  rail.lines.features.forEach((f, id) => {
    const { lines: _lines, ...p } = f.properties as typeof f.properties & {
      lines?: string[];
    };
    const c = color.get(p.line);
    out.push({
      type: "Feature",
      id,
      properties: { ...p, ...(c ? { color: c } : {}) },
      geometry: f.geometry,
      tippecanoe: { layer: PLAN_TILE_LAYERS.railLines },
    });
  });
  for (const f of rail.tracks.features) {
    if (f.properties.type !== "segment") continue;
    const p = f.properties;
    if (p.kind !== "yard" && !p.works) continue;
    const line = p.lines[0];
    const c = p.kind === "yard" || !line ? undefined : color.get(line);
    out.push({
      type: "Feature",
      properties: {
        kind: p.kind,
        line: line ?? "",
        ...(p.works ? { works: true } : {}),
        ...(c ? { color: c } : {}),
      },
      geometry: f.geometry as Geometry,
      tippecanoe: { layer: PLAN_TILE_LAYERS.railTracks },
    });
  }
  return out;
}
