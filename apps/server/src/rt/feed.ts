// One feed's GTFS-realtime on the leader (apps/server/README.md#real-time-service): polls its positions,
// trip updates and alerts on the feed's schedule within its daily cap (config/feeds/<feed>/feed.json →
// realtime.poll, packages/transit-core/src/rt/budget.ts), records every route, keeps the service
// changes, and serves what the live endpoint, /rt/history and /rt/status need. RtService runs one per
// feed, polled and recorded once however many views show it.

import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import type {
  FeedInfo,
  FeedRealtime,
} from "@transitopia/transit-core/config.ts";
import {
  compactSnapshot,
  decodeSnapshot,
  encodeSnapshot,
  isTracked,
  trackedOnly,
  untrackedRouteKey,
  type RtSnapshot,
  type RtVehicle,
} from "@transitopia/transit-core/rt/types.ts";
import type {
  LiveChangesSection,
  LiveVehiclesSection,
  VersionPointer,
} from "@transitopia/transit-core/rt/live.ts";
import { isTrainLine } from "@transitopia/transit-core/plan/types.ts";
import type { RtRouteAlert } from "@transitopia/transit-core/rt/changes.ts";
import {
  cadence,
  pollIntervalS,
  POLL_FEEDS,
  RequestLedger,
  type Cadence,
  type PollFeed,
} from "@transitopia/transit-core/rt/budget.ts";
import {
  addDays,
  localDate,
  isServiceDate,
  type ServiceDate,
} from "@transitopia/transit-core/time.ts";
import { feedPaths, readFeedConfig } from "@transitopia/data/paths.ts";
import { routesByGtfsId } from "@transitopia/data/route-ids.ts";
import {
  scheduledStopTimes,
  stopPositions,
  tripRoutes,
  type TripStopTimes,
} from "@transitopia/data/gtfs-day.ts";
import { resolveRouteId, withRealtimeIds } from "./route-ids.ts";
import type { LonLat } from "@transitopia/transit-core/geo.ts";
import {
  FreezeWatch,
  type FreezeFix,
} from "@transitopia/transit-core/rt/stale.ts";
import type { ProviderStatus } from "@transitopia/shared/admin-api.ts";
import { Recorder } from "./recorder.ts";
import { ServiceChanges } from "./changes.ts";
import type { Store } from "../store.ts";
import { serverConfig } from "../config.ts";
import {
  delayFor,
  delaysFromTimes,
  fetchAlerts,
  fetchPositions,
  fetchTripUpdates,
  NetworkError,
  tripFeedSummary,
  UndecodableError,
  type TripDelays,
  type TripFeedSummary,
  type Upstream,
} from "./upstream.ts";

/** Closed history hours kept filtered in memory for /rt/history. */
const HISTORY_CACHE_HOURS = 48;

export interface FeedPollerOptions {
  feed: FeedInfo & { realtime: FeedRealtime };
  /** Its key, when the feed needs one (realtime.apiKey). */
  apiKey: string | undefined;
  /** Poll upstream at all (RT_POLL). Without it, the last recording is served and nothing is fetched. */
  poll: boolean;
  /** Where the feed's recordings go (var/rt-history/<feed>/). */
  historyDir: string;
  record: boolean;
  store: Store | undefined;
  log: (msg: string) => void;
}

export class FeedPoller {
  readonly feed: FeedInfo & { realtime: FeedRealtime };
  readonly recorder: Recorder;
  readonly changes: ServiceChanges;
  readonly cadence: Cadence;
  private readonly upstream: Upstream;
  private readonly opts: FeedPollerOptions;
  private latest: RtSnapshot | null = null;
  private delays: TripDelays = new Map();
  private routeKeyById = new Map<string, string>();
  /** GTFS route_id → our key, for bus routes and train lines (alerts). */
  private alertKeyById = new Map<string, string>();
  private routesLoadedFrom: number | undefined;
  /**
   * GTFS trip_id → route_id, read when a positions poll has vehicles naming only their trip
   * (Calgary Transit's), and again after the timetable changes; undefined until then.
   */
  private tripRoute: Map<string, string> | undefined;
  /**
   * Yesterday's and today's scheduled stop times, for trip updates that predict times rather than
   * delays (delaysFromTimes); read when such a poll first comes, and again for a new day or timetable.
   */
  private stopTimes:
    | {
        today: ServiceDate;
        data: Promise<Map<ServiceDate, Map<string, TripStopTimes>>>;
      }
    | undefined;
  /** Where each stop is, by GTFS stop_id (frozen GPS checks). */
  private stopAt = new Map<string, LonLat>();
  /** Each bus's current run of repeated positions (packages/transit-core/src/rt/stale.ts); none until the config is read. */
  private freeze: FreezeWatch<RtVehicle> | undefined;
  /** Each endpoint's pending poll (one per endpoint: a tick schedules the next). */
  private timers: Partial<Record<PollFeed, ReturnType<typeof setTimeout>>> = {};
  /** Polls under way, which `stop` waits for. */
  private inFlight = new Set<Promise<void>>();
  private running = false;
  /** Per endpoint: when it last polled successfully and its last error, so one's success can't hide another's failure. */
  private endpoints: Record<
    PollFeed,
    { lastOkAt?: number; lastError?: string }
  > = { positions: {}, tripUpdates: {}, alerts: {} };
  /** Share of the latest poll's vehicles on a trip that have a delay (null before a poll). */
  private delayCoverage: number | null = null;
  /** Buses on a trip in the latest positions poll. */
  private busesOnTrips = 0;
  /** Since when coverage has been low with enough buses to judge (/healthz). */
  private lowCoverageSince: number | undefined;
  /** Trip id → route id of every bus on a trip in the latest positions poll (every route). */
  private busTrips = new Map<string, string | undefined>();
  /** The latest trip-updates poll, matched against busTrips (/rt/status → tripFeed). */
  private tripFeed: TripFeedSummary | null = null;
  private consecutiveErrors: Record<PollFeed, number> = {
    positions: 0,
    tripUpdates: 0,
    alerts: 0,
  };
  /** Quick retries since the last poll that succeeded (config/server/server.json → pollRetry). */
  private quickRetries: Record<PollFeed, number> = {
    positions: 0,
    tripUpdates: 0,
    alerts: 0,
  };
  upstreamCalls = 0;
  private ledger: RequestLedger;
  private nextPollAt: Partial<Record<PollFeed, number>> = {};
  private capped = false;
  /** When this process started polling as the leader (endpoints' ages count from here until their first success). */
  private pollingSince: number | undefined;
  private historyCache = new Map<string, Buffer>();

  constructor(opts: FeedPollerOptions) {
    this.opts = opts;
    this.feed = opts.feed;
    this.cadence = cadence(opts.feed.realtime, opts.feed.timezone);
    this.upstream = {
      name: opts.feed.name,
      rt: opts.feed.realtime,
      apiKey: opts.apiKey,
    };
    this.recorder = new Recorder(
      opts.historyDir,
      opts.feed.timezone,
      (t) => this.cadence.coverageGapMs(t),
      { emptyIsGap: true },
    );
    this.changes = new ServiceChanges(
      join(opts.historyDir, "changes"),
      opts.feed.timezone,
      opts.record,
    );
    this.ledger = new RequestLedger(this.schedule.dailyCap);
  }

  /** When /healthz fails trip updates: the server's default, with the feed's overrides. */
  private get tripUpdatesHealth() {
    const d = serverConfig.tripUpdatesHealth;
    const o = this.feed.realtime.tripUpdatesHealth;
    return {
      minCoverage: o?.minCoverage ?? d.minCoverage,
      minBuses: o?.minBuses ?? d.minBuses,
      lowForS: o?.lowForS ?? d.lowForS,
    };
  }

  private get schedule() {
    return this.feed.realtime.poll;
  }

  private log(msg: string): void {
    this.opts.log(`${this.feed.id}: ${msg}`);
  }

  /** Whether it has the key it needs (keyless feeds always do). */
  get hasKey(): boolean {
    return this.feed.realtime.apiKey === undefined || Boolean(this.opts.apiKey);
  }

  /** Whether it fetches upstream (RT_POLL, and its key if it needs one). */
  get polling(): boolean {
    return this.opts.poll && this.hasKey;
  }

  /** Why its vehicles are unavailable, if they are for a reason other than a failing poll. */
  private get unavailableReason(): string | undefined {
    if (!this.opts.poll) return `Not polling ${this.feed.name} here`;
    if (!this.hasKey) return `No ${this.feed.name} API key configured`;
    return undefined;
  }

  /** Start polling (the leader only). Serves the last recorded snapshot until the first poll. */
  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.freeze = new FreezeWatch(
      (await readFeedConfig(this.feed.id)).rt.frozenGps,
    );
    await this.loadRoutes();
    if (!this.polling) {
      if (this.opts.poll)
        this.log(
          `no ${this.feed.realtime.apiKey} (env or .secrets): real-time buses disabled, schedule estimates only.`,
        );
      return;
    }
    await this.recorder.init();
    await this.loadLedger();
    if (this.opts.record) {
      const last = await this.recorder.lastSnapshot();
      this.latest = last ? trackedOnly(last, this.routeKeyById) : null;
      // Freezes under way carry on from the recording; other runs began at an unknown time.
      if (last && this.freeze) {
        const lastReal = new Map(last.frozen?.map((v) => [v.id, v]));
        for (const v of last.vehicles)
          this.freeze.resume(v.id, v.ts, this.freezeFix(v), lastReal.get(v.id));
      }
    }
    const now = Date.now();
    const s = this.schedule;
    this.log(
      `polling ${this.feed.name} on a schedule (now every ${pollIntervalS(s, "positions", now, this.feed.timezone)}s positions, `
        + `${pollIntervalS(s, "tripUpdates", now, this.feed.timezone)}s trip updates, ${pollIntervalS(s, "alerts", now, this.feed.timezone)}s alerts; `
        + `${this.ledger.count(now)}/${s.dailyCap} requests used in the last 24 h); recording to ${this.recorder.dir}`,
    );
    this.pollingSince = Date.now();
    this.loop("tripUpdates", () => this.pollTripUpdates());
    this.loop("positions", () => this.pollPositions());
    this.loop("alerts", () => this.pollAlerts());
  }

  /** Stop polling; resolves once polls under way have finished. */
  async stop(): Promise<void> {
    this.running = false;
    for (const t of Object.values(this.timers)) clearTimeout(t);
    this.timers = {};
    await Promise.allSettled(this.inFlight);
  }

  // --- the request ledger ---

  /** Each feed's last 24 hours of requests, so a restart keeps counting (none without a store: tests). */
  private async loadLedger(): Promise<void> {
    if (!this.opts.store) return;
    this.ledger = new RequestLedger(
      this.schedule.dailyCap,
      await this.opts.store.recentRequests(this.feed.id),
    );
  }

  /**
   * Poll `endpoint` on the schedule: at its current interval, backing off on consecutive errors,
   * and never beyond the daily cap (every attempt counts, failed or not). The first poll continues
   * the schedule from the last recorded request, so a restart doesn't poll everything at once.
   */
  private loop(
    endpoint: PollFeed,
    /** Resolves to the response size (bytes), where known. */
    fn: () => Promise<number | void>,
  ): void {
    const s = this.schedule;
    const schedule = (at: number) => {
      this.nextPollAt[endpoint] = at;
      clearTimeout(this.timers[endpoint]);
      if (this.running)
        this.timers[endpoint] = setTimeout(
          () => {
            const p = tick().finally(() => this.inFlight.delete(p));
            this.inFlight.add(p);
          },
          Math.max(0, at - Date.now()),
        );
    };
    const record = (r: {
      ts: number;
      status?: number;
      bytes?: number | undefined;
      error?: string;
    }) =>
      void this.opts.store
        ?.recordRequest({ provider: this.feed.id, feed: endpoint, ...r })
        .catch((e: Error) =>
          this.log(`could not record request (${e.message})`),
        );
    const tick = async () => {
      if (!this.running) return;
      const now = Date.now();
      const allowedAt = this.ledger.nextAllowedAt(now);
      if (allowedAt > now) {
        if (!this.capped)
          this.log(
            `daily cap of ${s.dailyCap} requests reached; pausing until ${new Date(allowedAt).toISOString()}`,
          );
        this.capped = true;
        schedule(allowedAt);
        return;
      }
      this.capped = false;
      this.ledger.record(endpoint, now);
      this.upstreamCalls++;
      let delay = pollIntervalS(s, endpoint, now, this.feed.timezone) * 1000;
      try {
        const bytes = await fn();
        this.consecutiveErrors[endpoint] = 0;
        this.quickRetries[endpoint] = 0;
        this.endpoints[endpoint] = { lastOkAt: now };
        record({
          ts: now,
          status: 200,
          bytes: typeof bytes === "number" ? bytes : undefined,
        });
      } catch (e) {
        const error = e instanceof Error ? e.message : String(e);
        this.endpoints[endpoint] = {
          ...this.endpoints[endpoint],
          lastError: error,
        };
        record({ ts: now, error });
        // A connection that failed is usually fine a few seconds later, and a file cut short whole in
        // its next version; anything else, or one that keeps failing, backs off.
        const retry = serverConfig.pollRetry;
        const soonS =
          e instanceof NetworkError ? retry.networkErrorS
          : e instanceof UndecodableError ? retry.undecodableS
          : undefined;
        if (
          soonS !== undefined
          && this.quickRetries[endpoint] < retry.retries
        ) {
          this.quickRetries[endpoint]++;
          delay = soonS * 1000;
        } else {
          this.quickRetries[endpoint] = 0;
          const n = ++this.consecutiveErrors[endpoint];
          delay = Math.min(
            Math.max(300_000, delay),
            delay * 2 ** Math.min(4, n),
          );
        }
        this.log(
          `${endpoint} poll failed (${error}); retrying in ${Math.round(delay / 1000)}s`,
        );
      }
      schedule(now + delay);
    };
    const last = this.ledger.lastAt(endpoint);
    schedule(
      last === undefined ?
        Date.now()
      : last + pollIntervalS(s, endpoint, last, this.feed.timezone) * 1000,
    );
  }

  /**
   * GTFS route_id → our route key, from every archived version of the feed (route IDs can differ between
   * versions: routesByGtfsId). Reloaded whenever the feed's manifest changes, so routes added to the feed or its routes.json (and
   * rebuilt with `npm run data`) are picked up without restarting.
   */
  private async loadRoutes(): Promise<void> {
    try {
      const mtime = (await stat(feedPaths(this.feed.id).manifest)).mtimeMs;
      if (mtime === this.routesLoadedFrom) return;
      const map = new Map<string, string>();
      const alertKeys = new Map<string, string>();
      for (const [id, r] of await routesByGtfsId(this.feed.id)) {
        if (r.kind === "bus") map.set(id, r.key);
        if (r.kind === "bus" || isTrainLine(r)) alertKeys.set(id, r.key);
      }
      if (this.routesLoadedFrom !== undefined)
        this.log(
          `timetable data changed: now tracking ${new Set(map.values()).size} bus routes`,
        );
      // Trip updates and alerts may name routes by their real-time ids (realtime.routeId).
      this.routeKeyById = withRealtimeIds(map, this.feed.realtime.routeId);
      this.alertKeyById = withRealtimeIds(
        alertKeys,
        this.feed.realtime.routeId,
      );
      this.tripRoute = undefined;
      this.stopTimes = undefined;
      // Fixes can report yesterday's trips' stops after midnight.
      this.stopAt = await stopPositions(
        this.feed.id,
        addDays(localDate(Date.now(), this.feed.timezone), -1),
      );
      this.routesLoadedFrom = mtime;
      // Filtered hours depend on the routes drawn (trackedOnly).
      this.historyCache.clear();
    } catch (e) {
      this.log(
        `could not read the timetable manifest (${e instanceof Error ? e.message : String(e)}); run "npm run data:gtfs".`,
      );
    }
  }

  /** Reads `tripRoute` if it isn't read yet: the versions running yesterday and today (fixes after midnight report yesterday's trips). */
  private async loadTripRoutes(): Promise<void> {
    if (this.tripRoute) return;
    try {
      const today = localDate(Date.now(), this.feed.timezone);
      this.tripRoute = await tripRoutes(this.feed.id, [
        addDays(today, -1),
        today,
      ]);
    } catch (e) {
      this.tripRoute = new Map();
      this.log(
        `could not read trips (${e instanceof Error ? e.message : String(e)}); vehicles without a route_id are untracked`,
      );
    }
  }

  /** `stopTimes`, read if it isn't yet or is for another day; empty if the zips can't be read. */
  private async scheduledStopTimes(): Promise<
    Map<ServiceDate, Map<string, TripStopTimes>>
  > {
    const today = localDate(Date.now(), this.feed.timezone);
    if (this.stopTimes?.today !== today) {
      const t0 = Date.now();
      const data = scheduledStopTimes(this.feed.id, [
        addDays(today, -1),
        today,
      ]).then(
        (m) => {
          const trips = new Set([...m.values()].flatMap((d) => [...d.keys()]));
          this.log(
            `read ${trips.size} trips' scheduled stop times, to work out delays from predicted times (${Date.now() - t0} ms)`,
          );
          return m;
        },
        (e: unknown) => {
          this.log(
            `could not read scheduled stop times (${e instanceof Error ? e.message : String(e)}); buses whose trip updates give only times have no delay`,
          );
          return new Map<ServiceDate, Map<string, TripStopTimes>>();
        },
      );
      this.stopTimes = { today, data };
    }
    return this.stopTimes.data;
  }

  // --- polls ---

  private async pollAlerts(): Promise<void> {
    const decoded = await fetchAlerts(
      this.upstream,
      AbortSignal.timeout(serverConfig.fetchTimeoutS * 1000),
    );
    await this.opts.store?.recordAlerts(this.feed.id, decoded);
    // Bus route alerts (e.g. detours) and train line alerts, kept per day for playback.
    const alerts: Omit<RtRouteAlert, "seen">[] = [];
    for (const a of decoded) {
      const entities = a.entities.flatMap(({ routeId, ...rest }) => {
        const routeKey = this.alertKeyById.get(routeId);
        return routeKey ? [{ routeKey, ...rest }] : [];
      });
      if (!entities.length) continue;
      alerts.push({
        id: a.id,
        entities,
        stopIds: a.stopIds,
        periods: a.periods,
        ...(a.effect !== undefined ? { effect: a.effect } : {}),
        header: a.header,
        description: a.description,
      });
    }
    await this.changes.updateAlerts(alerts);
  }

  private async pollTripUpdates(): Promise<number> {
    const { delays, times, changes, trips, headerTs, bytes } =
      await fetchTripUpdates(
        this.upstream,
        AbortSignal.timeout(serverConfig.fetchTimeoutS * 1000),
      );
    if (times.size)
      delaysFromTimes(
        delays,
        times,
        await this.scheduledStopTimes(),
        this.feed.timezone,
      );
    this.delays = delays;
    this.reportTripFeed(
      tripFeedSummary({ trips, headerTs, bytes }, this.busTrips, Date.now()),
    );
    const today = localDate(Date.now(), this.feed.timezone);
    const rows = changes.map((c) => ({
      tripId: c.tripId,
      routeId: resolveRouteId(
        c.routeId,
        c.tripId,
        this.routeKeyById,
        this.tripRoute,
      ),
      date: c.startDate && isServiceDate(c.startDate) ? c.startDate : today,
      cancelled: c.cancelled,
      skippedStopIds: c.skippedStopIds,
    }));
    await this.opts.store?.recordTripChanges(this.feed.id, rows);
    await this.changes.updateTrips(
      rows.filter((c) => c.routeId && this.routeKeyById.has(c.routeId)),
    );
    return bytes;
  }

  /**
   * Keeps the latest trip-updates summary, and logs it while few buses' trips are in the feed (and
   * once when that recovers), so an empty feed and trip ids that no longer match tell themselves apart.
   */
  private reportTripFeed(t: TripFeedSummary): void {
    const wasLow = this.tripFeed !== null && this.tripFeedLow(this.tripFeed);
    this.tripFeed = t;
    const low = this.tripFeedLow(t);
    if (!low && !wasLow) return;
    const age =
      t.headerAgeS === null ? "no timestamp" : `${t.headerAgeS} s old`;
    const sample = (a: { tripId: string; routeId?: string }[]) =>
      a.map((x) => `${x.tripId} (route ${x.routeId ?? "?"})`).join(", ")
      || "none";
    this.log(
      low ?
        `trip updates match few buses: ${t.busesMatched} of ${t.busesOnTrips} buses' trips are in the feed; feed has ${t.trips} trips (${t.withStopDelays} with stop delays, ${t.matched} matched), ${Math.round(t.bytes / 1024)} KB, ${age}. Unmatched feed trips: ${sample(t.unmatchedTrips)}. Unmatched bus trips: ${sample(t.unmatchedBuses)}`
      : `trip updates match buses again: ${t.busesMatched} of ${t.busesOnTrips}`,
    );
  }

  private tripFeedLow(t: TripFeedSummary): boolean {
    return (
      t.busesOnTrips >= this.tripUpdatesHealth.minBuses
      && t.busesMatched / t.busesOnTrips < this.tripUpdatesHealth.minCoverage
    );
  }

  private async pollPositions(): Promise<number> {
    await this.loadRoutes();
    const fetchedAt = Date.now();
    const decoded = await fetchPositions(
      this.upstream,
      AbortSignal.timeout(serverConfig.fetchTimeoutS * 1000),
    );
    const vehicles: RtVehicle[] = [];
    let onTrips = 0;
    let withDelay = 0;
    /** Buses on a trip that the trip updates list, delay or not (for the log when coverage drops). */
    let inDelays = 0;
    const busTrips = new Map<string, string | undefined>();
    if (decoded.positions.some((p) => p.tripId && !p.routeId))
      await this.loadTripRoutes();
    for (const p of decoded.positions) {
      const routeId = resolveRouteId(
        p.routeId,
        p.tripId,
        this.routeKeyById,
        this.tripRoute,
      );
      const routeKey =
        (routeId ? this.routeKeyById.get(routeId) : undefined)
        ?? untrackedRouteKey(routeId);
      const v: RtVehicle = {
        id: p.vehicleId,
        routeKey,
        lat: p.lat,
        lon: p.lon,
        ts: p.ts ?? decoded.headerTs,
      };
      if (p.label) v.label = p.label;
      if (p.tripId) v.tripId = p.tripId;
      if (p.bearing !== undefined) v.bearing = p.bearing;
      if (p.stopSeq !== undefined) v.stopSeq = p.stopSeq;
      if (p.stopId) v.stopId = p.stopId;
      if (p.status !== undefined) v.status = p.status;
      const delay = delayFor(this.delays, p.tripId, p.stopSeq);
      if (delay !== undefined) v.delay = delay;
      if (p.tripId) {
        busTrips.set(p.tripId, routeId);
        onTrips++;
        if (delay !== undefined) withDelay++;
        if (this.delays.has(p.tripId)) inDelays++;
      }
      vehicles.push(v);
    }
    const all: RtSnapshot = { fetchedAt, headerTs: decoded.headerTs, vehicles };
    const frozen = this.watchFreezes(vehicles);
    if (frozen.length) all.frozen = frozen;
    this.latest = trackedOnly(all);
    this.busTrips = busTrips;
    // Not before trip updates have been read at all (positions may come back first after a start).
    this.delayCoverage =
      onTrips && this.endpoints.tripUpdates.lastOkAt !== undefined ?
        withDelay / onTrips
      : null;
    this.busesOnTrips = onTrips;
    const { minBuses, minCoverage } = this.tripUpdatesHealth;
    const low =
      this.delayCoverage !== null
      && onTrips >= minBuses
      && this.delayCoverage < minCoverage;
    // Logged as it drops and recovers, with what tells the causes apart: trips missing from the trip
    // updates, or listed without a delay (predicted times that couldn't be matched to the timetable).
    if (low !== (this.lowCoverageSince !== undefined)) {
      const okAt = this.endpoints.tripUpdates.lastOkAt;
      this.log(
        low ?
          `delay coverage low: ${withDelay} of ${onTrips} buses on trips have a delay; ${inDelays} of their trips are in the last trip updates (${this.delays.size} trips, ${okAt === undefined ? "no successful poll" : `polled ${Math.round((fetchedAt - okAt) / 1000)} s ago`})`
        : `delay coverage back: ${withDelay} of ${onTrips} buses on trips have a delay`,
      );
    }
    this.lowCoverageSince =
      low ? (this.lowCoverageSince ?? fetchedAt) : undefined;
    if (this.opts.record) await this.recorder.record(all);
    await this.opts.store?.recordPositions(
      this.feed.id,
      fetchedAt,
      decoded.headerTs,
      decoded.positions.map((p, i) => ({
        ...p,
        routeId:
          p.routeId ?? (p.tripId ? this.tripRoute?.get(p.tripId) : undefined),
        id: p.vehicleId,
        routeKey: isTracked(vehicles[i]!) ? vehicles[i]!.routeKey : undefined,
        ts: vehicles[i]!.ts,
        delay: vehicles[i]!.delay,
      })),
    );
    return decoded.bytes;
  }

  /**
   * Adds a poll's fixes to the freeze watch, and returns the last real fix of each bus whose
   * position is now frozen (RtSnapshot.frozen).
   */
  private watchFreezes(vehicles: RtVehicle[]): RtVehicle[] {
    const w = this.freeze;
    if (!w) return [];
    const out: RtVehicle[] = [];
    for (const v of vehicles) {
      w.add(v.id, v.ts, this.freezeFix(v), v);
      const real = w.lastReal(v.id);
      if (real) out.push(real);
    }
    return out;
  }

  private freezeFix(v: RtVehicle): FreezeFix {
    return {
      lat: v.lat,
      lon: v.lon,
      tripId: v.tripId,
      stop: v.stopId,
      stopAt: v.stopId ? this.stopAt.get(v.stopId) : undefined,
    };
  }

  // --- what clients get ---

  /** Whether the latest snapshot is too old to show, and why data is unavailable, if it is. */
  private freshness(now: number): { stale: boolean; error?: string } {
    const ageS = this.latest ? (now - this.latest.fetchedAt) / 1000 : null;
    const stale =
      ageS === null
      || !this.latest
      || ageS * 1000 > this.cadence.staleAfterMs(this.latest.fetchedAt);
    const error =
      this.unavailableReason
      ?? (stale ? this.endpoints.positions.lastError : undefined);
    return error ? { stale, error } : { stale };
  }

  /** Its sections of the feed's live endpoint: "vehicles" and "changes". */
  async liveSections(now = Date.now()): Promise<{
    vehicles: LiveVehiclesSection;
    changes: LiveChangesSection;
  }> {
    const live = this.freshness(now);
    const vehicles: LiveVehiclesSection = {
      kind: "vehicles",
      encoding: "rt-snapshot/1",
      status:
        !this.latest ? "unavailable"
        : live.stale ? "stale"
        : "ok",
      // A stale snapshot isn't shown (schedule estimates are), so it isn't sent.
      data: this.latest && !live.stale ? compactSnapshot(this.latest) : null,
    };
    if (live.error) vehicles.error = live.error;
    // Service changes for the dates the live view shows: today's and yesterday's (after midnight).
    const versions: Record<string, VersionPointer> = {};
    const today = localDate(now, this.feed.timezone);
    for (const date of [addDays(today, -1), today]) {
      const { version } = await this.changes.versioned(date);
      versions[date] = {
        version,
        path: `feeds/${this.feed.id}/days/${date}/changes/${version}.json`,
      };
    }
    return { vehicles, changes: { kind: "changes", versions } };
  }

  /** When its next upstream poll is due, if it polls. */
  nextDataAt(): number | undefined {
    if (!this.polling) return undefined;
    const due = Object.values(this.nextPollAt);
    return due.length ? Math.min(...due) : undefined;
  }

  /** Recorder coverage intervals (GET /rt/coverage). */
  coverage(from: number, to: number): [number, number][] {
    return this.recorder.coverage(from, to);
  }

  /**
   * A recorded hour with only the routes we draw, gzipped (GET /rt/history). The files hold every
   * route; closed hours are filtered once and kept for a while.
   */
  async trackedHour(
    date: string,
    hour: string,
  ): Promise<{ body: Buffer; closed: boolean } | undefined> {
    await this.loadRoutes();
    const f = await this.recorder.hourFile(date, hour);
    if (!f) return undefined;
    const hit = this.historyCache.get(f.path);
    if (hit) return { body: hit, closed: true };
    const buf = await readFile(f.path);
    const lines: string[] = [];
    for (const line of (f.gzip ? gunzipSync(buf) : buf)
      .toString("utf8")
      .split("\n")) {
      if (!line) continue;
      try {
        lines.push(
          encodeSnapshot(trackedOnly(decodeSnapshot(line), this.routeKeyById)),
        );
      } catch {
        // The open hour's last line may be half written.
      }
    }
    const out = gzipSync(lines.length ? `${lines.join("\n")}\n` : "");
    if (f.gzip) {
      this.historyCache.set(f.path, out);
      while (this.historyCache.size > HISTORY_CACHE_HOURS)
        this.historyCache.delete(this.historyCache.keys().next().value!);
    }
    return { body: out, closed: f.gzip };
  }

  /** Requests used against the daily cap, and when each endpoint polls next. */
  budgetStatus(now = Date.now()): ProviderStatus["budget"] {
    const s = this.schedule;
    const intervalsS = Object.fromEntries(
      POLL_FEEDS.map((f) => [f, pollIntervalS(s, f, now, this.feed.timezone)]),
    );
    const nextPollInS = Object.fromEntries(
      Object.entries(this.nextPollAt).map(([f, at]) => [
        f,
        Math.max(0, Math.round((at - now) / 1000)),
      ]),
    );
    return {
      cap: s.dailyCap,
      used24h: this.ledger.count(now),
      capped: this.capped,
      intervalsS,
      nextPollInS,
    };
  }

  /** Its part of GET /rt/status (no secrets). */
  status(now = Date.now()): ProviderStatus {
    return {
      name: this.feed.name,
      polling: this.polling,
      hasKey: this.hasKey,
      pollingForS:
        this.pollingSince === undefined ?
          null
        : Math.round((now - this.pollingSince) / 1000),
      upstreamCalls: this.upstreamCalls,
      budget: this.budgetStatus(now),
      lastSnapshotAgeS:
        this.latest ? (now - this.latest.fetchedAt) / 1000 : null,
      vehicles: this.latest?.vehicles.length ?? 0,
      lastError: this.endpoints.positions.lastError ?? null,
      feeds: Object.fromEntries(
        POLL_FEEDS.map((f) => [
          f,
          {
            lastOkAgeS:
              this.endpoints[f].lastOkAt === undefined ?
                null
              : Math.round((now - this.endpoints[f].lastOkAt!) / 1000),
            lastError: this.endpoints[f].lastError ?? null,
          },
        ]),
      ),
      delayCoverage: this.delayCoverage,
      busesOnTrips: this.busesOnTrips,
      lowCoverageForS:
        this.lowCoverageSince === undefined ?
          null
        : Math.round((now - this.lowCoverageSince) / 1000),
      tripFeed: this.tripFeed,
      minDelayCoverage: this.tripUpdatesHealth.minCoverage,
      maxLowCoverageS: this.tripUpdatesHealth.lowForS,
    };
  }
}
