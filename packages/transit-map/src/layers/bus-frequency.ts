// Colours bus corridors and stop ticks by how often buses pass (packages/transit-map/README.md#bus-corridors):
// tiers from CorridorFrequency's worst waits, written as MapLibre feature state so changing the time or the window
// never re-tiles a source. Recomputed only when the date, window, hidden routes, focused route or
// (for "now") the five-minute bucket of the time change. While a route is focused (its card is open),
// the corridors it runs on show its own frequency and colour, and the rest are dimmed (`dim`); a
// combined route likewise, on the corridors of its stretch (packages/transit-map/README.md#route-focus).
// Corridors whose routes don't run in the window are `idle`: drawn dotted grey, not left out.

import type { Map as MlMap } from "maplibre-gl";
import type {
  FrequencyWindow,
  Starts,
} from "@transitopia/transit-core/schedule/frequency.ts";
import {
  CorridorFrequency,
  corridorStyle,
  type ComboFrequencies,
} from "@transitopia/transit-core/plan/corridor-frequency.ts";
import {
  brandedRoutes,
  PLAN_TILE_LAYERS,
} from "@transitopia/transit-core/plan/tiles.ts";
import { bandIndex } from "@transitopia/shared/frequency.ts";
import type { ServicePlan } from "@transitopia/transit-core/plan/types.ts";
import type { ServiceDate } from "@transitopia/transit-core/time.ts";
import { tickStops } from "./static.ts";
import type { FeedIds } from "./ids.ts";

/** "Now" counts trips in the hour from the shown time, refreshed in steps of this many seconds. */
const NOW_STEP_S = 300;

/**
 * Where "Now"'s hour starts for a shown time (service seconds): the time, to the step before it
 * (NOW_STEP_S), so the colours change only every few minutes. Hosts label the window with it.
 */
export function nowWindowStart(seconds: number): number {
  return Math.floor(seconds / NOW_STEP_S) * NOW_STEP_S;
}
/**
 * What the map focuses on: a route (its card is open), or a combined route: its routes, its
 * departures from its start (`sources`: its stretch is drawn in their frequency, as its card shows
 * it), and the corridors (per set, by id) and stops (plan indices) along its stretch. Without its
 * corridors (their refs still loading, or none published), those carrying all its routes stand in.
 */
export type Focus =
  | { route: string }
  | {
      /** Tells one combined route from another. */
      key: string;
      routes: ReadonlySet<string>;
      sources: readonly Starts[];
      corridors:
        | { detailed: ReadonlySet<number>; overview: ReadonlySet<number> }
        | undefined;
      stops: ReadonlySet<number>;
    };

/**
 * What a stop's tick shows (packages/transit-map/README.md#bus-corridors): the worst wait its tier is
 * for (minutes, Infinity when nothing shown runs), `idle` (no service but a shown route), `dim` (off
 * the focused route) and its brand (an index into the plan's routes with their own colour, or -1).
 */
export interface StopStyle {
  wait: number;
  idle: boolean;
  dim: boolean;
  brand: number;
}

/**
 * The style of a tick drawn for a stop several loaded feeds serve (docs/DESIGN.md#shared-stops), or
 * one of a feed's twins (docs/DESIGN.md#twin-stops): from its own feed's style for it (`own`) and
 * every other copy's. Its tier is the best of the copies on the focus (or of all of them, with none
 * on it), as a stop's routes are the best of theirs; routes of different feeds aren't merged along a
 * shared stretch. A brand shows only where every copy is in its own feed and shows it.
 */
export function mergeStopStyles(
  own: StopStyle,
  copies: readonly { style: StopStyle; sameFeed: boolean }[],
): StopStyle {
  const all = [own, ...copies.map((c) => c.style)];
  const lit = all.filter((s) => !s.dim);
  const pool = lit.length ? lit : all;
  const wait = Math.min(...pool.map((s) => s.wait));
  return {
    wait,
    idle: !Number.isFinite(wait) && pool.some((s) => s.idle),
    dim: !lit.length,
    brand:
      copies.every((c) => c.sameFeed && c.style.brand === own.brand) ?
        own.brand
      : -1,
  };
}

/** Where a set of features' state goes: a tile layer of the plan's tiles, or the stop ticks' source. */
interface Target {
  source: string;
  sourceLayer?: string | undefined;
}

export class BusFrequencyLayer {
  readonly plan: ServicePlan;
  private readonly ids: FeedIds;
  private readonly combos: CorridorFrequency;
  /** Per target: its features' ids (corridor or stop index) and their combos. */
  private readonly targets: (Target & {
    set: "detailed" | "overview" | "stops";
    ids: number[];
    combo: Int32Array;
    /** Short corridors and the corridors they join (none for stops). */
    short: [number, number[]][];
    stops: boolean;
    /**
     * Per feature, the state last set (UNSET: none since invalidate): `style` encodes tier, idle
     * and dim (styleCode), `brand` the brand index or -1. Only changes are set: MapLibre rebuilds a
     * tile's paint data for every feature given state, changed or not.
     */
    style: Int32Array;
    brand: Int32Array;
  })[];
  /** Brand index (brandedRoutes order) per routeDir, or -1. */
  private readonly brandOf: number[];
  private key = "";
  /** Per tick stop (the stops target's order): its style as last worked out (`update`). */
  private stopStyles: StopStyle[] = [];
  /** Tick stops' positions in the stops target, by stop_id. */
  private readonly stopAt: Map<string, number>;
  /** Every shown route's frequencies, as last applied. */
  private rates: ComboFrequencies | undefined;
  /** Bumped whenever update applies new rates (so the engine knows to re-colour vehicles). */
  version = 0;

  /** For a plan with corridors (`plan.corridorInfo`), drawn by its feed's layers (`ids`). */
  constructor(plan: ServicePlan, ids: FeedIds) {
    this.plan = plan;
    this.ids = ids;
    this.combos = new CorridorFrequency(plan);
    const brands = brandedRoutes(plan).map((r) => r.key);
    this.brandOf = this.combos.routeDirs.map((rd) => brands.indexOf(rd.route));
    const info = plan.corridorInfo!;
    const corridors = (
      sourceLayer: string,
      set: (typeof info)["detailed"],
      name: "detailed" | "overview",
    ) => ({
      set: name,
      source: ids.lines,
      sourceLayer,
      ids: set.combo.map((_, i) => i),
      combo: Int32Array.from(set.combo),
      short: set.short,
      stops: false,
      style: new Int32Array(set.combo.length).fill(UNSET),
      brand: new Int32Array(set.combo.length).fill(UNSET),
    });
    const stopIds = tickStops(plan);
    this.stopAt = new Map(stopIds.map((s, i) => [plan.stops[s]!.id, i]));
    this.targets = [
      corridors(PLAN_TILE_LAYERS.corridors, info.detailed, "detailed"),
      corridors(PLAN_TILE_LAYERS.overviewCorridors, info.overview, "overview"),
      {
        set: "stops",
        source: ids.busTicks,
        ids: stopIds,
        combo: this.combos.combosOfStops(stopIds),
        short: [],
        stops: true,
        style: new Int32Array(stopIds.length).fill(UNSET),
        brand: new Int32Array(stopIds.length).fill(UNSET),
      },
    ];
  }

  /**
   * Forget what was applied, after the sources were re-created: and clear their feature state,
   * which MapLibre keeps by feature id across new data. Removing it isn't enough: MapLibre applies a
   * source's state changes only while it's drawn, and changes still queued (the detailed corridors'
   * while zoomed out) outlive a removal followed by new state. So the next update also sets every
   * feature's state, `brand` included.
   */
  invalidate(map: MlMap): void {
    this.key = "";
    this.stopStyles = [];
    for (const t of this.targets) {
      t.style.fill(UNSET);
      t.brand.fill(UNSET);
      if (map.getSource(t.source))
        map.removeFeatureState(
          t.sourceLayer ?
            { source: t.source, sourceLayer: t.sourceLayer }
          : { source: t.source },
        );
    }
  }

  /**
   * Work out the corridors' and stops' tiers for the time, window, hidden routes and focus, and set
   * the corridors' feature state; the stops' is set by `writeStops`. Returns whether anything was
   * worked out again (the stops then need writing).
   */
  update(
    map: MlMap,
    date: ServiceDate,
    seconds: number,
    window: FrequencyWindow,
    hidden: ReadonlySet<string>,
    focus: Focus | undefined,
  ): boolean {
    if (!map.getSource(this.ids.lines)) return false;
    const step = window === "now" ? nowWindowStart(seconds) : 0;
    const focusKey =
      !focus ? ""
      : "route" in focus ? focus.route
      : `${focus.key}|${focus.corridors ? 1 : 0}|${focus.sources.map((x) => x.offset).join()}`;
    const key = `${date}|${window}|${step}|${[...hidden].join(",")}|${focusKey}`;
    if (key === this.key) return false;
    this.key = key;
    this.version++;
    const query =
      window === "now" ?
        { date, from: step, seconds: 3600 }
      : ("weekdays" as const);
    const all = this.combos.frequencies(query, (route) => !hidden.has(route));
    this.rates = all;
    const focused: (route: string) => boolean =
      !focus ? () => true
      : "route" in focus ? (route) => route === focus.route
      : (route) => focus.routes.has(route);
    const own = focus && this.combos.frequencies(query, focused);
    // A combined route's stretch is one frequency, its buses' merged departures from its start.
    const segmentWait =
      focus && "sources" in focus ?
        this.combos.waitOf(query, focus.sources)
      : undefined;
    // Frequency tiers count every route: where a route with its own colour is drawn in it, it
    // covers the tier line; where it isn't (limited service), its buses count like any other.
    // Without service in the window, a corridor carrying a route that isn't hidden is `idle`
    // (drawn dotted grey), so a route mentioned in the UI is never missing from the map.
    const shownOn = new Map<number, boolean>();
    const carriesShown = (c: number) => {
      let shown = shownOn.get(c);
      if (shown === undefined) {
        shown = this.combos.combos[c]!.units.some(
          (u) => !hidden.has(this.combos.routeDirs[u.routeDir]!.route),
        );
        shownOn.set(c, shown);
      }
      return shown;
    };
    for (const t of this.targets) {
      const onFocus = Array.from(t.combo, (c, i) => {
        if (!focus) return true;
        if ("route" in focus) return this.serves(c, focus.route);
        const id = t.ids[i]!;
        if (t.set === "stops") return focus.stops.has(id);
        if (focus.corridors) return focus.corridors[t.set].has(id);
        return [...focus.routes].every((r) => this.serves(c, r));
      });
      const ratesAt = (i: number) => (own && onFocus[i] ? own : all);
      const { waits, brands } = corridorStyle(
        this.combos,
        t.combo,
        t.short,
        this.brandOf,
        ratesAt,
        t.stops,
      );
      const styles = t.ids.map((_, i): StopStyle => {
        const wait =
          segmentWait !== undefined && onFocus[i] ? segmentWait : waits[i]!;
        return {
          wait,
          idle: !Number.isFinite(wait) && carriesShown(t.combo[i]!),
          dim: !onFocus[i],
          brand: brands.get(i) ?? -1,
        };
      });
      if (t.stops) this.stopStyles = styles;
      else this.write(map, t, (i) => styles[i]!);
    }
    return true;
  }

  /** A tick stop's style as last worked out (`update`), or undefined for a stop without a tick. */
  stopStyle(stop: string): StopStyle | undefined {
    const i = this.stopAt.get(stop);
    return i === undefined ? undefined : this.stopStyles[i];
  }

  /**
   * Set the stop ticks' feature state: each its style as last worked out, or as `merged` gives it
   * (by stop_id: a stop other loaded feeds serve too, `mergeStopStyles`).
   */
  writeStops(
    map: MlMap,
    merged: ReadonlyMap<string, StopStyle> | undefined,
  ): void {
    const t = this.targets.find((x) => x.stops)!;
    if (!map.getSource(t.source) || !this.stopStyles.length) return;
    const { stops } = this.plan;
    this.write(
      map,
      t,
      (i) => merged?.get(stops[t.ids[i]!]!.id) ?? this.stopStyles[i]!,
    );
  }

  /** Set a target's features' state, where it changed. */
  private write(
    map: MlMap,
    t: (typeof this.targets)[number],
    styleOf: (i: number) => StopStyle,
  ): void {
    t.ids.forEach((id, i) => {
      const { wait, idle, dim, brand } = styleOf(i);
      const tier = Number.isFinite(wait) ? bandIndex(wait) : -1;
      const code = styleCode(tier, idle, dim);
      if (code === t.style[i] && brand === t.brand[i]) return;
      map.setFeatureState(
        { ...target(t), id },
        code === t.style[i] ? { brand }
        : brand === t.brand[i] ? { tier, idle, dim }
        : { tier, idle, dim, brand },
      );
      t.style[i] = code;
      t.brand[i] = brand;
    });
  }

  /**
   * The routes running along a corridor (a feature of the tile layer `sourceLayer`) at the time and
   * in the window last applied, busiest first: what a tap on it selects. Where none runs then (an
   * idle corridor), every route along it.
   */
  routesOn(sourceLayer: string, id: number): string[] {
    const t = this.targets.find((x) => x.sourceLayer === sourceLayer);
    const c = t?.combo[id];
    if (c === undefined || !this.rates) return [];
    const rates = this.rates.trips[c]!;
    const best = new Map<string, number>();
    this.combos.combos[c]!.units.forEach((u, k) => {
      const route = this.combos.routeDirs[u.routeDir]!.route;
      best.set(route, Math.max(best.get(route) ?? 0, rates[k]!));
    });
    const running = [...best].filter(([, n]) => n > 0);
    return (running.length ? running : [...best])
      .sort((a, b) => b[1] - a[1])
      .map(([r]) => r);
  }

  /**
   * A route's worst wait (minutes) in its better direction, in the window last applied: the
   * frequency its corridors show while it's focused (wherever it runs its whole service), and its
   * vehicles' colour. Infinity when it doesn't run then; undefined for a route not shown.
   */
  routeWait(route: string): number | undefined {
    return this.rates?.routeWaits.get(route);
  }

  /** Whether a combo's buses include the route's. */
  private serves(combo: number, route: string): boolean {
    return this.combos.combos[combo]!.units.some(
      (u) => this.combos.routeDirs[u.routeDir]!.route === route,
    );
  }
}

/** A feature with no state set since invalidate: style codes are never negative, brands -1 at least. */
const UNSET = -2;
const styleCode = (tier: number, idle: boolean, dim: boolean): number =>
  ((tier + 1) << 2) | (idle ? 2 : 0) | (dim ? 1 : 0);
const target = (t: Target): Target =>
  t.sourceLayer ?
    { source: t.source, sourceLayer: t.sourceLayer }
  : { source: t.source };
