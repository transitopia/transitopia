// Which of a feed's GTFS routes a plan draws, and how (packages/transit-core/DESIGN.md#routes): every
// route by default, modelled from its GTFS route_type, with the feed's routes.json overriding some
// (matched by name, never route_id) and excluding others.

import type { Config, FeedInfo, RouteConfig, RouteMatch } from "../config.ts";
import type { PlanRoute, RouteKind, RouteMode } from "./types.ts";

/** The routes.txt fields this reads. */
export interface GtfsRouteRow {
  route_id?: string | undefined;
  route_short_name?: string | undefined;
  route_long_name?: string | undefined;
  route_type?: string | undefined;
  route_color?: string | undefined;
  route_text_color?: string | undefined;
}

interface Model {
  kind: RouteKind;
  mode: RouteMode;
}

const BUS: Model = { kind: "bus", mode: "bus" };
const RAIL: Model = { kind: "shape", mode: "rail" };
const LIGHT_RAIL: Model = { kind: "shape", mode: "light-rail" };
const FERRY: Model = { kind: "shape", mode: "ferry" };

/**
 * How a route is modelled without an entry in routes.json, from its GTFS route_type (basic and
 * extended types). Buses run on GTFS-RT; rail and ferries along their shapes (track-level rail
 * needs an entry: kind "track"); light rail, trams and streetcars (0, 900–906: Calgary's CTrain,
 * Edmonton's LRT, Seattle's Link) along their shapes as mode "light-rail". Anything else (cable
 * cars, demand-responsive service such as type 715) is left out unless routes.json says how to draw it.
 */
export function defaultModel(routeType: string | undefined): Model | undefined {
  const t = Number(routeType);
  if (t === 3 || t === 11 || (t >= 700 && t < 800 && t !== 715) || t === 800)
    return BUS;
  if (
    t === 1
    || t === 2
    || t === 12
    || (t >= 100 && t < 200)
    || (t >= 400 && t < 500)
  )
    return RAIL;
  if (t === 0 || t === 900 || (t > 900 && t < 907)) return LIGHT_RAIL;
  if (t === 4 || t === 1000 || t === 1200) return FERRY;
  return undefined;
}

/**
 * A route's key without an override: its short name as riders know it ("025" → "25", "N17"), else
 * its long name in lower case with dashes ("SeaBus" → "seabus").
 */
export function defaultKey(row: GtfsRouteRow): string | undefined {
  const short = (row.route_short_name ?? "").trim();
  if (short) return short.replace(/^0+(?=\d)/, "");
  const long = (row.route_long_name ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  return long || undefined;
}

/** "25 King Edward", "N17 UBC/Downtown Night Bus", "SeaBus". */
export function defaultLabel(row: GtfsRouteRow, key: string): string {
  const short = (row.route_short_name ?? "").trim();
  const long = (row.route_long_name ?? "").trim();
  if (!short) return long || key;
  return long ? `${key} ${long}` : key;
}

/** A match field holding a regular expression (route_short_name_pattern). */
const PATTERN = "_pattern";

export function matches(
  row: GtfsRouteRow,
  m: RouteMatch | readonly RouteMatch[],
): boolean {
  if (Array.isArray(m)) return m.some((x: RouteMatch) => matches(row, x));
  return Object.entries(m).every(([field, value]) => {
    const pattern = field.endsWith(PATTERN);
    const name = (
      row[field.replace(PATTERN, "") as keyof GtfsRouteRow] ?? ""
    ).trim();
    return pattern ?
        new RegExp(`^(?:${value})$`, "i").test(name)
      : name.toLowerCase() === value.toLowerCase();
  });
}

function hexColor(v: string | undefined, fallback: string): string {
  return v && /^[0-9a-f]{6}$/i.test(v) ? `#${v.toLowerCase()}` : fallback;
}

/** Without a GTFS colour (TransLink's buses have none): drawn by frequency anyway. */
const NO_COLOR = "#666666";
/** Rail and ferries first, then buses in their own colour, then the other buses. */
const groupOf = (r: PlanRoute) =>
  r.mode !== "bus" ? 0
  : r.brand ? 1
  : 2;
const byNumber = new Intl.Collator(undefined, { numeric: true });

export interface RouteSelection {
  routes: PlanRoute[];
  /** Routes left out, and why (excluded, or a route_type with no default model). */
  skipped: { row: GtfsRouteRow; reason: string }[];
  /** routes.json entries that matched no route in the feed (not an error: routes come and go). */
  unmatched: RouteConfig[];
}

/**
 * The plan's routes from a feed's routes.txt and its routes.json, keyed as the feed says (feed.json →
 * routeKey: by name, else by route_id, with the name as `shortName`). Sorted by group (rail and
 * ferries, buses in their own colour, other buses), then as listed in routes.json, then by key, numbers in order. GTFS routes
 * are one route, the first one's with the others in `mergedGtfsRouteIds`, when an entry's `match`
 * lists several and they match it, or when they'd get the same key and have the same route_type (a
 * feed holding two schedule periods, each with its own route ids and some routes renamed: Calgary's;
 * list the rows newest first for the newest names). Otherwise throws when an entry matches more
 * than one route, or two routes would share a key.
 */
export function selectRoutes(
  rows: readonly GtfsRouteRow[],
  cfg: Config<"routes">,
  feed: string,
  dataset: string | undefined,
  keyBy: FeedInfo["routeKey"] = "name",
): RouteSelection {
  const routes: PlanRoute[] = [];
  const skipped: RouteSelection["skipped"] = [];
  const used = new Set<RouteConfig>();
  /** Each route's first GTFS route's default key and route_type: a row with both is the same route. */
  const firsts = new Map<string, string>();
  const identity = (row: GtfsRouteRow) =>
    `${defaultKey(row) ?? ""}\n${(row.route_type ?? "").trim()}`;
  const sameRoute = (row: GtfsRouteRow, key: string) =>
    firsts.get(key) === identity(row);
  const merge = (into: PlanRoute, row: GtfsRouteRow) =>
    (into.mergedGtfsRouteIds ??= []).push(row.route_id!);
  for (const row of rows) {
    if (cfg.exclude?.some((x) => matches(row, x.match))) {
      skipped.push({ row, reason: "excluded in routes.json" });
      continue;
    }
    const over = cfg.routes.find((c) => matches(row, c.match));
    if (over && used.has(over)) {
      const into = routes.find((r) => r.key === over.key);
      if (!into || !(Array.isArray(over.match) || sameRoute(row, into.key)))
        throw new Error(
          `routes.json: ${over.key} matches more than one GTFS route`,
        );
      merge(into, row);
      continue;
    }
    if (over) used.add(over);
    const model = defaultModel(row.route_type);
    if (!model && !(over?.kind && over.mode)) {
      skipped.push({
        row,
        reason: `route_type ${row.route_type ?? "(none)"} has no default model: add it to routes.json (kind, mode) or exclude it`,
      });
      continue;
    }
    const name = defaultKey(row);
    const key = over?.key ?? (keyBy === "route_id" ? row.route_id : name);
    if (!key) {
      skipped.push({
        row,
        reason: "no name to key it by: add it to routes.json",
      });
      continue;
    }
    const into = routes.find((r) => r.key === key);
    if (into && !over && sameRoute(row, key)) {
      merge(into, row);
      continue;
    }
    if (into)
      throw new Error(
        `Two routes have the key ${key} (GTFS route ${row.route_id}): give one a key in routes.json`,
      );
    firsts.set(key, identity(row));
    const mode = over?.mode ?? model!.mode;
    const shortName = name && name !== key ? name : undefined;
    routes.push({
      feed,
      key,
      ...(shortName ? { shortName } : {}),
      label: over?.label ?? defaultLabel(row, shortName ?? key),
      ...(over?.serviceName ? { serviceName: over.serviceName } : {}),
      kind: over?.kind ?? model!.kind,
      mode,
      brand: over?.brand ?? mode !== "bus",
      color: over?.color ?? hexColor(row.route_color, NO_COLOR),
      textColor: hexColor(row.route_text_color, "#ffffff"),
      gtfsRouteId: row.route_id!,
      ...(dataset ? { dataset } : {}),
    });
  }
  const listed = (k: string) => {
    const i = cfg.routes.findIndex((c) => c.key === k);
    return i < 0 ? Infinity : i;
  };
  routes.sort(
    (a, b) =>
      groupOf(a) - groupOf(b)
      || listed(a.key) - listed(b.key)
      || byNumber.compare(a.key, b.key),
  );
  return {
    routes,
    skipped,
    unmatched: cfg.routes.filter((c) => !used.has(c)),
  };
}
