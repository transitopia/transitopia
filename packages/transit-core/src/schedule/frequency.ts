// How often something runs, from the timetable (packages/transit-core/DESIGN.md#frequency): the one
// counter behind the route card, the stop cards' rows, the map's bus corridors and stop ticks, and
// the plan's weekday figures. Two numbers: the worst wait, the longest a rider arriving in the window
// could wait, and the average wait of one arriving at a random time. Bands follow the worst wait.

import { indexCalendar } from "../gtfs/calendar.ts";
import { patternStarts, type ServicePlan } from "../plan/types.ts";
import { addDays, dayOfWeek, type ServiceDate } from "../time.ts";
import type { PreparedPlan } from "./engine.ts";

const HOUR = 3600;
const DAY = 24 * HOUR;

/** The route card's day strip: an hour cell from 05:00 to 01:00 (service hours, may exceed 24). */
export const DAY_HOURS: readonly number[] = Array.from(
  { length: 21 },
  (_, i) => 5 + i,
);

/** What the map's bus corridors show: the hour from the shown time, or regular weekdays. */
export type FrequencyWindow = "now" | "day";

/**
 * The weekday figure's hours (from a service day's start): 06:00 to 21:00, the hours most riders
 * travel; later hours are a time on the slider away with "now".
 */
export const DAY_WINDOW = { fromH: 6, toH: 21 } as const;

/**
 * In the weekday figure no gap counts as longer than this (s), and time without service (before the
 * first bus, after the last) counts as a gap this long: no bus for an hour is at least as bad as
 * hourly service, and a route without Sunday service drops a band rather than to nothing. A
 * presentation choice.
 */
export const NO_SERVICE_GAP_S = HOUR;

/**
 * The weekday figure is the gap (`minuteGaps`) buses keep to for this share of DAY_WINDOW: "a bus at
 * least every N minutes, two thirds of the time". Most of the day has to be good, so a route
 * frequent only at peak isn't (it's the gap at most times, not the gap at most counted departures,
 * which peaks would outnumber), while the odd long gap in frequent service (bunching, a short
 * turn) doesn't set it. A presentation choice (packages/transit-core/DESIGN.md#frequency).
 */
export const WEEKDAY_SHARE = 2 / 3;

/** How often something runs in a window. */
export interface Frequency {
  /** Worst wait (minutes): the longest a rider arriving in the window could wait (`worstWait`). */
  wait: number;
  /** Average wait (minutes) for a rider arriving at a random time in the window (`averageWait`). */
  averageWait: number;
  departures: number;
}

/**
 * Departures somewhere, as trips by start time: per service_id, sorted start times (service
 * seconds), shifted by `offset` seconds to the time they pass the place counted at (0 at the start).
 */
export interface Starts {
  byService: Readonly<Record<string, ArrayLike<number>>>;
  offset: number;
}

export type ServicesOn = (date: ServiceDate) => Iterable<string>;

/**
 * The longest a rider arriving in [from, to) waits, in seconds: from the window's start to the first
 * departure, between departures, and from the last to the next one after the window, at most the
 * window's length. Where service ends (nothing follows the window's last departure within the
 * window's length: the last train to Braid, or the evening's last bus), the gap after it doesn't
 * count, only the gaps before; with no gap before it either (one last trip), the window counts as
 * one without service. `times` are sorted and include the first departure at or after `to` if there
 * is one. Undefined when nothing departs in the window.
 */
export function worstWait(
  times: ArrayLike<number>,
  from: number,
  to: number,
): number | undefined {
  const window = to - from;
  let i = lowerBound(times, from);
  if (i >= times.length || times[i]! >= to) return undefined;
  let worst = times[i]! - from;
  let gaps = 0;
  for (; i + 1 < times.length && times[i]! < to; i++) {
    const gap = times[i + 1]! - times[i]!;
    // The gap out of the window counts only while service carries on.
    if (times[i + 1]! < to || gap <= window) {
      worst = Math.max(worst, gap);
      gaps++;
    }
  }
  return gaps ? Math.min(worst, window) : window;
}

/** How often departures at sorted `times` run in [from, from + seconds), or undefined when none do. */
export function frequencyOf(
  times: ArrayLike<number>,
  from: number,
  seconds: number,
): Frequency | undefined {
  const to = from + seconds;
  const wait = worstWait(times, from, to);
  if (wait === undefined) return undefined;
  const n = lowerBound(times, to) - lowerBound(times, from);
  return {
    wait: wait / 60,
    averageWait: averageWait(times, from, to)! / 60,
    departures: n,
  };
}

/**
 * The average wait (s) of a rider arriving at a random time in [from, to): over each gap, half of
 * it, weighted by its length, so uneven service waits longer than half the average gap (more riders
 * arrive in the long gaps). As in `worstWait`, after the last departure where service ends nobody
 * is counted, and one last trip counts as no service (half the window). Undefined when nothing
 * departs in the window.
 */
export function averageWait(
  times: ArrayLike<number>,
  from: number,
  to: number,
): number | undefined {
  let i = lowerBound(times, from);
  if (i >= times.length || times[i]! >= to) return undefined;
  // The integral of the wait over arrival times, and how long arrivals are counted for.
  let sum = (times[i]! - from) ** 2 / 2;
  let span = times[i]! - from;
  let gaps = 0;
  for (; i + 1 < times.length && times[i]! < to; i++) {
    const a = times[i]!;
    const b = times[i + 1]!;
    if (b < to) {
      sum += (b - a) ** 2 / 2;
      span += b - a;
      gaps++;
    } else if (b - a <= to - from) {
      // Arrivals until the window's end, for the next departure after it.
      sum += ((b - a) ** 2 - (b - to) ** 2) / 2;
      span += to - a;
      gaps++;
    }
  }
  return gaps ? sum / span : (to - from) / 2;
}

/**
 * The sorted departure times (service seconds of `date`) of `sources` from `from` until `to`, and
 * the first one at or after `to`. The previous service day's trips can run after midnight (times
 * past 24:00), and the next day's before the window ends, so all three are searched.
 */
export function departuresAround(
  servicesOn: ServicesOn,
  sources: readonly Starts[],
  date: ServiceDate,
  from: number,
  to: number,
): number[] {
  const out: number[] = [];
  let next = Infinity;
  for (const k of [-1, 0, 1]) {
    const shift = k * DAY;
    for (const service of servicesOn(addDays(date, k)))
      for (const s of sources) {
        const a = s.byService[service];
        if (!a?.length) continue;
        const d = shift + s.offset;
        const hi = lowerBound(a, to - d);
        for (let i = lowerBound(a, from - d); i < hi; i++) out.push(a[i]! + d);
        if (hi < a.length) next = Math.min(next, a[hi]! + d);
      }
  }
  out.sort((a, b) => a - b);
  if (next < Infinity) out.push(next);
  return out;
}

/** How many departures of `sources` are in [from, to) on a date. */
export function countIn(
  servicesOn: ServicesOn,
  sources: readonly Starts[],
  date: ServiceDate,
  from: number,
  to: number,
): number {
  let n = 0;
  for (const k of [-1, 0, 1])
    for (const service of servicesOn(addDays(date, k)))
      for (const s of sources) {
        const a = s.byService[service];
        if (!a?.length) continue;
        const d = k * DAY + s.offset;
        n += lowerBound(a, to - d) - lowerBound(a, from - d);
      }
  return n;
}

// --- Regular weekdays ---

/**
 * The days of a feed a regular week is taken from: its first 5 weeks. A holiday or a week's break
 * is outvoted there, and a later timetable period (winter service from late November, a summer
 * timetable) doesn't stand for the feed when it has months more dates than the current one.
 */
const REGULAR_WEEK_DAYS = 35;

/**
 * A regular week of the feed, Monday to Sunday: for each weekday, the first date with the set of
 * services that weekday most often has in the feed's first weeks (REGULAR_WEEK_DAYS). Holidays and
 * other one-off days have sets of their own (or a weekday's set on another weekday), so they drop
 * out without a list.
 */
export function regularWeek(
  servicesOn: ServicesOn,
  feedStart: ServiceDate,
  feedEnd: ServiceDate,
): ServiceDate[] {
  const seen: Map<string, { date: ServiceDate; n: number }>[] = Array.from(
    { length: 7 },
    () => new Map(),
  );
  const last = addDays(feedStart, REGULAR_WEEK_DAYS - 1);
  for (let d = feedStart; d <= feedEnd && d <= last; d = addDays(d, 1)) {
    const key = [...servicesOn(d)].sort().join(",");
    const byKey = seen[dayOfWeek(d)]!;
    const cur = byKey.get(key);
    if (cur) cur.n++;
    else byKey.set(key, { date: d, n: 1 });
  }
  return seen.flatMap((byKey) => {
    let best: { date: ServiceDate; n: number } | undefined;
    for (const v of byKey.values()) if (!best || v.n > best.n) best = v;
    return best ? [best.date] : [];
  });
}

/**
 * The regular week's Monday to Friday (`regularWeek`): what the weekday figure is for. Weekend
 * service, often much less frequent, would set even the most frequent route's band.
 */
export function regularWeekdays(
  servicesOn: ServicesOn,
  feedStart: ServiceDate,
  feedEnd: ServiceDate,
): ServiceDate[] {
  return regularWeek(servicesOn, feedStart, feedEnd).filter(
    (d) => dayOfWeek(d) < 5,
  );
}

/**
 * The days a weekday figure is measured on, each kind once: days of `regularWeekdays` with the
 * same services, and the same the day before (its trips can run after midnight), have the same
 * departures, so Monday to Friday are usually two kinds (Monday, after Sunday, and the rest), and
 * each counts as many times as it occurs.
 */
export interface WeekdaySample {
  dates: ServiceDate[];
  weights: number[];
}

export function weekdaySample(
  servicesOn: ServicesOn,
  days: readonly ServiceDate[],
): WeekdaySample {
  const key = (d: ServiceDate) => [...servicesOn(d)].sort().join(",");
  const byKey = new Map<string, number>();
  const sample: WeekdaySample = { dates: [], weights: [] };
  for (const date of days) {
    const k = `${key(addDays(date, -1))}|${key(date)}`;
    const i = byKey.get(k);
    if (i !== undefined) sample.weights[i]!++;
    else {
      byKey.set(k, sample.dates.length);
      sample.dates.push(date);
      sample.weights.push(1);
    }
  }
  return sample;
}

/** Minutes in DAY_WINDOW. */
const WINDOW_MINUTES = ((DAY_WINDOW.toH - DAY_WINDOW.fromH) * HOUR) / 60;

/**
 * Each minute of DAY_WINDOW on each date of `sample`, in order: the gap between the departures
 * either side of it, in whole seconds, at most NO_SERVICE_GAP_S, which a minute with none within
 * that much either side (before the first, after the last) counts as. Undefined when nothing runs
 * in those hours.
 */
export function minuteGaps(
  servicesOn: ServicesOn,
  sample: WeekdaySample,
  sources: readonly Starts[],
): Uint16Array | undefined {
  const from = DAY_WINDOW.fromH * HOUR;
  const to = DAY_WINDOW.toH * HOUR;
  const out = new Uint16Array(sample.dates.length * WINDOW_MINUTES);
  let any = false;
  sample.dates.forEach((date, d) => {
    // From a longest gap before the window, for the gap its first minutes are in.
    const times = departuresAround(
      servicesOn,
      sources,
      date,
      from - NO_SERVICE_GAP_S,
      to,
    );
    if (times.some((t) => t >= from && t < to)) any = true;
    let next = 0;
    for (let k = 0; k < WINDOW_MINUTES; k++) {
      // The middle of the minute, so a departure on the minute starts the next gap.
      const at = from + k * 60 + 30;
      while (next < times.length && times[next]! <= at) next++;
      out[d * WINDOW_MINUTES + k] =
        next === 0 || next === times.length ?
          NO_SERVICE_GAP_S
        : Math.min(
            Math.round(times[next]! - times[next - 1]!),
            NO_SERVICE_GAP_S,
          );
    }
  });
  return any ? out : undefined;
}

/** Minute by minute, the shortest of several `minuteGaps`; undefined when none has service. */
export function bestGaps(
  options: readonly Uint16Array[],
): Uint16Array | undefined {
  const [first, ...rest] = options;
  if (!first) return undefined;
  const out = first.slice();
  for (const g of rest)
    for (let k = 0; k < out.length; k++) if (g[k]! < out[k]!) out[k] = g[k]!;
  return out;
}

/**
 * `weekdayFigure`'s working arrays, reused: it's called for thousands of corridor combos at once.
 * Each minute's best gap, and the time (minutes, by the days' weights) at each gap (s).
 */
let bestGap = new Uint16Array(0);
const timeAtGap = new Float64Array(NO_SERVICE_GAP_S + 1);

/**
 * The weekday figure (minutes) of the best of several options (a route's directions, or the routes
 * and shared stretches along a corridor), each its `minuteGaps` over `sample`: each minute, the
 * shortest gap of any of them; the figure is the shortest gap N such that buses come at least every
 * N minutes for WEEKDAY_SHARE of that time. Undefined when none runs in those hours.
 */
export function weekdayFigure(
  sample: WeekdaySample,
  options: readonly (Uint16Array | undefined)[],
): number | undefined {
  const n = sample.dates.length * WINDOW_MINUTES;
  if (bestGap.length < n) bestGap = new Uint16Array(n);
  let first: Uint16Array | undefined;
  for (const g of options) {
    if (!g) continue;
    if (!first) {
      first = g;
      bestGap.set(g);
    } else
      for (let k = 0; k < n; k++) if (g[k]! < bestGap[k]!) bestGap[k] = g[k]!;
  }
  if (!first) return undefined;
  timeAtGap.fill(0);
  let total = 0;
  for (let d = 0; d < sample.dates.length; d++) {
    const weight = sample.weights[d]!;
    for (let k = d * WINDOW_MINUTES; k < (d + 1) * WINDOW_MINUTES; k++)
      timeAtGap[bestGap[k]!]! += weight;
    total += weight * WINDOW_MINUTES;
  }
  // The first gap at which WEEKDAY_SHARE of the time is covered (less a rounding error, so two
  // thirds of 900 minutes is 600, not 601).
  const need = total * WEEKDAY_SHARE - 1e-9;
  let covered = 0;
  for (let gap = 0; gap < NO_SERVICE_GAP_S; gap++) {
    covered += timeAtGap[gap]!;
    if (covered >= need) return gap / 60;
  }
  return NO_SERVICE_GAP_S / 60;
}

/** The weekday figure (`weekdayFigure`) of the best of several options, each by its sources. */
export function weekdayWait(
  servicesOn: ServicesOn,
  days: readonly ServiceDate[],
  options: readonly (readonly Starts[])[],
): number | undefined {
  const sample = weekdaySample(servicesOn, days);
  return weekdayFigure(
    sample,
    options.map((sources) => minuteGaps(servicesOn, sample, sources)),
  );
}

/** How many departures of `sources` are in DAY_WINDOW over the days `sample` stands for. */
export function weekdayCount(
  servicesOn: ServicesOn,
  sample: WeekdaySample,
  sources: readonly Starts[],
): number {
  return sample.dates.reduce(
    (n, date, d) =>
      n
      + sample.weights[d]!
        * countIn(
          servicesOn,
          sources,
          date,
          DAY_WINDOW.fromH * HOUR,
          DAY_WINDOW.toH * HOUR,
        ),
    0,
  );
}

// --- Routes ---

/**
 * A route's trips by start time in each direction: its patterns' (`ServicePlan.patterns[].starts`,
 * or its trips'). Empty when the plan hasn't the route.
 */
export function routeStarts(
  plan: Pick<ServicePlan, "patterns" | "trips">,
  starts: readonly Record<string, number[]>[],
  routeKey: string,
): Starts[][] {
  const byDir = new Map<number, Starts[]>();
  for (const p of plan.patterns) {
    if (p.route !== routeKey) continue;
    let l = byDir.get(p.direction);
    if (!l) byDir.set(p.direction, (l = []));
    l.push({ byService: starts[p.id]!, offset: 0 });
  }
  return [...byDir.values()];
}

/**
 * The better of a route's directions in a window: the one with the shorter worst wait (the more
 * departures when equal). Each direction is a passenger's choice, and a branching line's trips in
 * one direction all serve its trunk.
 */
export function bestDirection(
  servicesOn: ServicesOn,
  dirs: readonly (readonly Starts[])[],
  date: ServiceDate,
  from: number,
  seconds: number,
): Frequency | undefined {
  let best: Frequency | undefined;
  for (const sources of dirs) {
    const f = frequencyOf(
      departuresAround(servicesOn, sources, date, from, from + seconds),
      from,
      seconds,
    );
    if (
      f
      && (!best
        || f.wait < best.wait
        || (f.wait === best.wait && f.departures > best.departures))
    )
      best = f;
  }
  return best;
}

const routeStartsCache = new WeakMap<ServicePlan, Map<string, Starts[][]>>();

function startsOfRoute(pp: PreparedPlan, routeKey: string): Starts[][] {
  let byRoute = routeStartsCache.get(pp.plan);
  if (!byRoute) routeStartsCache.set(pp.plan, (byRoute = new Map()));
  let dirs = byRoute.get(routeKey);
  if (!dirs) {
    dirs = routeStarts(pp.plan, patternStarts(pp.plan), routeKey);
    byRoute.set(routeKey, dirs);
  }
  return dirs;
}

/**
 * How often a route runs, counted by when its trips start, in the `seconds` from `from` (service
 * seconds) on a date: its better direction (`bestDirection`). The window is a length, not an end,
 * so the result doesn't pick up floating-point error from a fractional `from`.
 */
export function routeFrequency(
  pp: PreparedPlan,
  routeKey: string,
  date: ServiceDate,
  from: number,
  seconds: number,
): Frequency | undefined {
  return bestDirection(
    pp.servicesOn,
    startsOfRoute(pp, routeKey),
    date,
    from,
    seconds,
  );
}

/** How often a route runs in each hour of DAY_HOURS on a date. */
export function hourlyFrequency(
  pp: PreparedPlan,
  routeKey: string,
  date: ServiceDate,
): (Frequency | undefined)[] {
  return DAY_HOURS.map((h) =>
    routeFrequency(pp, routeKey, date, h * HOUR, HOUR),
  );
}

/** A route's weekday figure: its directions' (`weekdayWait`), the better one at each minute. */
export function routeWeekdayWait(
  servicesOn: ServicesOn,
  days: readonly ServiceDate[],
  dirs: readonly (readonly Starts[])[],
): number | undefined {
  return weekdayWait(servicesOn, days, dirs);
}

/**
 * Every route's weekday figure (`routeWeekdayWait`, minutes to a tenth), for the published plan
 * (`PlanRoute.weekdayWait`).
 */
export function routeWeekdayWaits(
  plan: Pick<
    ServicePlan,
    "patterns" | "trips" | "routes" | "calendar" | "feedStart" | "feedEnd"
  >,
): Map<string, number> {
  const servicesOn = indexCalendar(plan.calendar);
  const days = regularWeekdays(servicesOn, plan.feedStart, plan.feedEnd);
  const starts = patternStarts(plan);
  const out = new Map<string, number>();
  for (const r of plan.routes) {
    const w = routeWeekdayWait(
      servicesOn,
      days,
      routeStarts(plan, starts, r.key),
    );
    if (w !== undefined) out.set(r.key, Math.round(w * 10) / 10);
  }
  return out;
}

// --- Day types ---

export interface DayType {
  /** A date with this set of services, the first found from the start date. */
  date: ServiceDate;
  /** The services that run (sorted), which is what makes days alike. */
  services: string[];
}

/**
 * The feed's kinds of day, in the order they come from `from` (so the first is that day's): dates
 * alike when the same services run. Looks `days` ahead, within the feed's validity.
 */
export function dayTypes(
  pp: PreparedPlan,
  from: ServiceDate,
  days = 14,
): DayType[] {
  const out: DayType[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < days; i++) {
    const date = addDays(from, i);
    if (date > pp.plan.feedEnd) break;
    const services = [...pp.servicesOn(date)].sort();
    const key = services.join(",");
    if (!services.length || seen.has(key)) continue;
    seen.add(key);
    out.push({ date, services });
  }
  return out;
}

function lowerBound(a: ArrayLike<number>, x: number): number {
  let lo = 0;
  let hi = a.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (a[mid]! < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
