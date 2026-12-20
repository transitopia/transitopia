// The transit engine, mounted imperatively on a MapLibre map the host owns (packages/transit-map/README.md):
// clock → playback → WebGL each frame, without React. Hosts read a small snapshot store (throttled
// to a few updates a second, plus every discrete change) with useSyncExternalStore, and call the
// methods here for controls.

import { LngLat, type Map as MlMap } from "maplibre-gl";
import type { Theme } from "@transitopia/map-style/basemap.ts";
import { CardTrail } from "@transitopia/shared/card-trail.ts";
import { realtimeOf } from "@transitopia/shared/datasets.ts";
import {
  addDays,
  serviceDayStart,
  tzOffsetMs,
  type ServiceDate,
} from "@transitopia/transit-core/time.ts";
import type {
  Bounds,
  FeedManifest,
  PlanRoute,
  ServicePlan,
} from "@transitopia/transit-core/plan/types.ts";
import type { PlacesFile } from "@transitopia/shared/features.ts";
import {
  firstBoarding,
  placeName,
  shortId,
} from "@transitopia/transit-core/plan/display.ts";
import type { VehicleState } from "@transitopia/transit-core/schedule/engine.ts";
import type { Departure } from "@transitopia/transit-core/schedule/departures.ts";
import { segmentLines } from "@transitopia/transit-core/schedule/shared-segment.ts";
import type { LonLat } from "@transitopia/transit-core/geo.ts";
import {
  DAY_HOURS,
  type Frequency,
  type FrequencyWindow,
} from "@transitopia/transit-core/schedule/frequency.ts";
import {
  ROUTE_GROUPS,
  type RouteGroup,
} from "@transitopia/transit-core/plan/route-groups.ts";
import { Clock } from "./clock.ts";
import {
  PlanStore,
  SERVICE_DAY_ROLLOVER_H,
  baysOf,
  displayServiceDate,
  hubsOf,
  placesOf,
  sharedStopCopies,
  sharedStopOwners,
  stopFeatures,
  tickRoutes,
  manifestInstants,
} from "./plans.ts";
import {
  PLACE_LAYERS,
  SEGMENT_FOCUS,
  SELECTED_PLACE_RADIUS_PX,
  SELECTED_PLACE_SOURCE,
  applyStopsVisibility,
  VEHICLES_BEFORE_LAYER,
  removeSources,
  setFocus,
  setSelectedPlace,
} from "./layers/static.ts";
import { applyBrandColors } from "./overview.ts";
import { VEHICLES_LAYER, VehicleLayer } from "./layers/vehicles.ts";
import { metresPerPixel } from "./layers/vehicle-geometry.ts";
import {
  mergeStopStyles,
  nowWindowStart,
  type Focus,
  type StopStyle,
} from "./layers/bus-frequency.ts";
import { PICKABLE_TRACK_LAYERS } from "./layers/tracks.ts";
import { isStreetOrLabelLayer } from "@transitopia/map-style/basemap.ts";
import { applyLineVisibility, firstFeedLayer } from "./layers/order.ts";
import { TraceLayer } from "./layers/trace.ts";
import {
  brandedRoutes,
  PLAN_TILE_LAYERS,
} from "@transitopia/transit-core/plan/tiles.ts";
import { readUrl, writeUrl, type Place, type UrlState } from "./url.ts";
import {
  resolveSelect,
  selectKey,
  vehicleKey,
  vehicleOfKey,
  type SelectContext,
} from "./select.ts";
import type { RtMode } from "./rt.ts";
import type { ServiceAlert } from "./alerts.ts";
import { LivePoller } from "./live.ts";
import {
  sectionOf,
  type VersionPointer,
} from "@transitopia/transit-core/rt/live.ts";
import {
  placeChoice,
  placeLocation,
  placeMarker,
  placeSnapshot,
  stopCard,
  type ForeignBays,
  type PickChoice,
  type PickMenu,
  type PlaceGroup,
  type PlaceSnapshot,
  type RouteSnapshot,
  type SharedSnapshot,
} from "./places.ts";
import { loadPref, savePref } from "./prefs.ts";
import type { FeedConfig } from "./config.ts";
import {
  FeedSlot,
  type FeedVehicles,
  type VehicleKind,
  type RouteDay,
  type SegmentInfo,
} from "./feed-slot.ts";
import { feedKey, routeId, splitFeedKey, vehicleId } from "./keys.ts";
import { stationFeatureId } from "./hubs.ts";

export type { Theme };
export type { RtMode };
export type { FeedConfig };
export type { RouteDay };
export { routeId, vehicleId };
export { RATES } from "./clock.ts";

export interface TransitEngineOptions {
  /** URL prefix of the published data (…/data/feeds/<feed>/manifest.json), ending in "/". */
  dataBase: string;
  /** URL prefix of the RT service (…/feeds/<id>/live), ending in "/"; omit for schedules only. */
  apiBase?: string | undefined;
  theme: Theme;
  /** Segment ids and platform markers on the tracks (?debug=1). */
  debug?: boolean | undefined;
  /** Initial time, rate and selection; defaults to the current URL. */
  initial?: UrlState | undefined;
  /**
   * Every feed the engine may show, each with its config (kinematics, real time, and rail and
   * ferries where it has them), checked. Each is loaded into a slot of its own while its coverage
   * is in view (packages/transit-map/README.md#feeds). The first one's time zone is the clock's.
   */
  feeds: readonly FeedConfig[];
  /**
   * Called once when the published data has been rebuilt since the engine started and its files
   * can no longer be loaded (`PlanStore.rebuilt`): the host disposes of the engine and makes a new
   * one, which starts from the URL (time and selection, written just before).
   */
  onRebuilt?: (() => void) | undefined;
}

export interface SelectedVehicle {
  /** Its id across feeds (`vehicleId`). */
  id: string;
  /** Undefined when the vehicle isn't in service at the shown time. */
  vehicle: VehicleState | undefined;
  route: PlanRoute | undefined;
  /** The card of the stop it's at or heading for (its station's for a platform), if known. */
  stop: Place | undefined;
  /**
   * Its trip as a rider would name it: when and where it starts (and that place's card), and the
   * trip id as its agency's riders see it (packages/transit-core/src/plan/display.ts). Undefined
   * when the trip isn't in the plan.
   */
  trip:
    | { start: number; from: string; fromPlace: Place; shortId: string }
    | undefined;
  /** Who runs it ("TransLink", "BC Transit"): its timetable's agency, where the plan names one. */
  operator: string | undefined;
  /** Registry ids of the data behind it (@transitopia/shared/datasets.ts), for its card's credits. */
  datasets: string[];
}

export type { Place };
export type { Departure };
export type { ServiceAlert };
export type {
  PickChoice,
  PickMenu,
  PlaceGroup,
  PlaceSnapshot,
  RouteSnapshot,
  SharedSnapshot,
};

/** A card to open: a vehicle's, or a place's (station, exchange, stop or route line). */
export type CardTarget = { vehicle: string } | { place: Place };

export { DAY_HOURS };
export type { Frequency };

export interface TransitSnapshot {
  /** Shown instant, epoch ms (updated a few times a second while playing). */
  t: number;
  /**
   * The time zone the time bar shows: its feed's (`clockFeed`, packages/transit-map/README.md#time-zones),
   * the open card's feed, else the feed at the map's centre.
   */
  timezone: string;
  /** When the time bar's zone last changed to another UTC offset (Date.now()), to flash its label. */
  zoneChangedAt: number | undefined;
  /** Feeds with stops in view are in zones with different UTC offsets at t. */
  mixedZones: boolean;
  /**
   * Displayed service date (YYYYMMDD) and its description ("Weekday", "Sunday/holiday", …), the
   * time bar's feed's.
   */
  serviceDate: ServiceDate;
  serviceLabel: string;
  playing: boolean;
  rate: number;
  live: boolean;
  /** The time slider's span for the displayed service day, epoch ms. */
  sliderRange: [number, number];
  /** First and last service dates with a timetable (YYYYMMDD). */
  dateRange: [string, string] | undefined;
  /** Where real bus positions exist within the slider span, epoch ms. */
  coverage: [number, number][];
  rt: { mode: RtMode; label: string; title: string };
  /**
   * Train line alerts changing how a line in view runs at the shown time
   * (packages/transit-core/DESIGN.md#train-alerts), for the time bar.
   */
  alerts: ServiceAlert[];
  /** Every feed's routes. */
  routes: PlanRoute[];
  /** Each route's groups (the layers panel's switches, `routeGroups`), by `routeId`. */
  groups: ReadonlyMap<string, readonly RouteGroup[]>;
  /** Groups switched off: their routes are hidden unless another of their groups is on. */
  hiddenGroups: ReadonlySet<RouteGroup>;
  /** Routes not drawn (`routeId`s): those whose every group is hidden. */
  hidden: ReadonlySet<string>;
  /** Routes with their own colour are drawn in it; otherwise every route is coloured by frequency. */
  showBrandColors: boolean;
  /** Station and bus stop markers and labels are drawn, when route lines are (`routeLines` "on"). */
  showStops: boolean;
  /** The basemap's streets and labels are drawn, when route lines aren't (`routeLines` not "on"). */
  showStreets: boolean;
  /** Which vehicles are drawn: none, only those with real positions, or every one (estimates too). */
  vehicles: VehicleChoice;
  /** Route lines drawn, hidden, or hidden with the trails vehicles leave drawn instead. */
  routeLines: RouteLinesChoice;
  /** A shown plan draws bus corridors (packages/transit-map/README.md#bus-corridors). */
  corridors: boolean;
  /**
   * The map draws the shown plans' lines: their tiles in view have loaded. Until then a host can keep
   * drawing something in their place (the site's overview tiles).
   */
  linesReady: boolean;
  /** What corridor colours count: the hour from the shown time, or the weekday figure. */
  busFrequency: FrequencyWindow;
  /** "Now"'s hour as the corridors count it (epoch ms, `nowWindowStart`): [from, to). */
  busFrequencyHour: [number, number];
  /** The camera keeps the selected vehicle in view. */
  following: boolean;
  selected: SelectedVehicle | undefined;
  /** The selected station, stop, route line or combined route (exclusive with a selected vehicle). */
  place: PlaceSnapshot | RouteSnapshot | SharedSnapshot | undefined;
  /** The title of the card `back()` returns to, when this one was opened from another card. */
  back: string | undefined;
  /** A tap near several things: what it might have meant, to choose from (`choose`). */
  pick: PickMenu | undefined;
  /** Registry ids (@transitopia/shared/datasets.ts) of the data drawn right now. */
  datasets: string[];
  /**
   * A `?select=` key no feed loaded has (a feature elsewhere, or one only the resolver knows): the
   * host can look it up (GET /features/<key>) and move the map there; the engine selects it once a
   * feed loaded there has it.
   */
  elsewhere: string | undefined;
  /** Some feed's coverage is in view (zoomed out too, while the engine is hidden). */
  inCoverage: boolean;
}

/** The layers panel's Vehicles: which are drawn (the selected vehicle always is). */
export type VehicleChoice = "none" | "live" | "all";
const VEHICLE_CHOICES: readonly VehicleChoice[] = ["none", "live", "all"];

/**
 * The layers panel's Route lines: drawn, hidden, or hidden while the vehicles in view leave trails
 * (`TraceLayer`).
 */
export type RouteLinesChoice = "off" | "trace" | "on";
const ROUTE_LINES_CHOICES: readonly RouteLinesChoice[] = ["off", "trace", "on"];

/** A feed the engine may show (TransitEngineOptions.feeds), loaded while it's in view. */
interface FeedEntry {
  config: FeedConfig;
  manifest: FeedManifest;
  /** Where it runs (FeedManifest.coverage). */
  coverage: Bounds | null;
  /** Its slot while loaded. */
  slot: FeedSlot | undefined;
  /** Unsubscribes the engine from its slot. */
  unsubscribe: (() => void) | undefined;
  /** When the view (with its margin) stopped overlapping its coverage, while loaded (performance.now()). */
  leftAt: number | undefined;
}

const RT_BADGE: Record<RtMode, [string, string]> = {
  live: ["Buses: live", "Bus positions from real-time data"],
  recorded: [
    "Buses: recorded",
    "Bus positions replayed from recorded real-time data",
  ],
  loading: [
    "Buses: loading…",
    "Loading recorded bus positions: estimated from the schedule until they arrive",
  ],
  estimated: [
    "Buses: estimated",
    "No real-time data recorded for this time: bus positions estimated from the schedule",
  ],
  unavailable: [
    "Buses: estimated",
    "Real-time data unavailable: bus positions estimated from the schedule",
  ],
};

/**
 * Clock changes (a seek on every slider input while scrubbing) write the URL at most this often:
 * Safari throws after ~100 history.replaceState calls in 10 s.
 */
const URL_WRITE_THROTTLE_MS = 300;
/**
 * Tapping a vehicle follows it only at this speed or slower (|rate|): constant panning at 60×+ is
 * disorienting (docs: apps/web/README.md#follow; the 10× cutoff is a guess).
 */
const FOLLOW_MAX_RATE = 10;
/** Pan when the followed vehicle comes within this fraction of the visible area's edge. */
const REVEAL_EDGE_FRACTION = 0.15;
const REVEAL_PAN_MS = 600;
/** Starting to follow eases to the vehicle over this long; then it's held at the centre. */
const FOLLOW_START_MS = 500;
/** While following, a change in the chrome's padding eases to the new centre over at least this long. */
const PADDING_EASE_MS = 300;
/** A scroll zoom whose camera hasn't moved for this long is finished (see scrollZoomSettled). */
const SCROLL_ZOOM_SETTLED_MS = 50;
/** Snapshot refresh while playing (discrete changes publish immediately). */
const SNAPSHOT_INTERVAL_MS = 200;
/**
 * With the time, zoom and inputs unchanged (paused), vehicles are recomputed this often anyway:
 * some inputs age with wall-clock time and announce no change (live data going stale).
 */
const IDLE_RECOMPUTE_MS = 1000;
/**
 * Bus frequencies (corridor, stop tick and vehicle colours, and "Now"'s label) follow the clock at
 * most this often: dragging the slider crosses a five-minute step nearly every frame, and working
 * them out again took a quarter of the main thread while it was shown for a frame (2026-10-31).
 */
const FREQUENCY_INTERVAL_MS = 250;
/**
 * How far ahead of today a date can be picked: many agencies publish only a few weeks of timetable,
 * or change it before the dates come, and looking further ahead isn't what the map is for (Braden
 * MacDonald, 2026-11-03).
 */
const DATE_AHEAD_DAYS = 14;
/**
 * While playing, vehicles are recomputed (and the map repainted) for a new time only once the
 * fastest could have moved this far on screen (px): zoomed out, a train moves about a pixel a
 * second, and recomputing every vehicle every frame kept the main thread busy for nothing.
 */
const MAX_STEP_PX = 0.5;
/**
 * Viewport culling: vehicles are worked out only where they may be within the view grown by this
 * fraction of its size on every side, and again once the view leaves that area
 * (packages/transit-map/README.md#rendering).
 */
const CULL_MARGIN = 0.5;
/** A tapped place is brought into view after this long, once its card is up and measured. */
const REVEAL_DELAY_MS = 150;
/** Tap tolerance around stations and stops (px). */
const PLACE_PICK_PX = 8;
/** A tap's menu lists at most this many things (packages/transit-map/README.md#tap-menu). */
const MAX_PICK_CHOICES = 8;
/** Station and exchange names: a tap menu offers the place wherever its name is tapped. */
const NAME_LAYERS = new Set(["stations-label", "exchanges-label"]);
/** Route lines a tap can pick a route from (bus, ferry and rail lines, and SkyTrain track). */
const ROUTE_LAYERS = [
  "routes-bus",
  "routes-bus-limited",
  "corridors-brand",
  "corridors-overview-brand",
  // Regular routes, drawn as the corridors they share (packages/transit-map/README.md#bus-corridors).
  "corridors",
  "corridors-overview",
  "corridors-idle",
  "corridors-overview-idle",
  "routes-shape",
  "routes-shape-inactive",
  "routes-track",
  ...PICKABLE_TRACK_LAYERS,
];
/**
 * The focus another feed's layers get while a feed's route is focused (bus-frequency.ts): no route
 * has this key, so all of theirs are dimmed.
 */
const ELSEWHERE: Focus = { route: SEGMENT_FOCUS };
/**
 * A feed loads while the view, grown by this fraction of its size on every side, overlaps its
 * coverage, so a feed panned towards is in before it's on screen.
 */
const FEED_MARGIN = 0.5;
/** A feed that has left the view and its margin is unloaded after this long… */
const FEED_UNLOAD_MS = 2 * 60_000;
/** …or sooner, oldest first, while more than this many are loaded. */
const MAX_FEEDS_LOADED = 4;
/** Unloading is checked this often (ms), besides whenever the view settles. */
const FEED_CHECK_MS = 5_000;
const SLIDER_START_S = SERVICE_DAY_ROLLOVER_H * 3600;
const SLIDER_END_S = (24 + SERVICE_DAY_ROLLOVER_H) * 3600;

export class TransitEngine {
  readonly clock: Clock;
  /** Every feed the engine may show, in the host's order. */
  private readonly feeds: readonly FeedEntry[];
  /** The loaded feeds' slots, in the host's order (packages/transit-map/README.md#feeds). */
  private slots: FeedSlot[] = [];
  /** The feed whose single values the snapshot shows (`pickPrimary`). */
  private primaryFeed: string | undefined;
  /** The view when it last settled, and grown by FEED_MARGIN. */
  private view: Bounds | undefined;
  private near: Bounds | undefined;
  private lastFeedCheck = 0;
  private readonly map: MlMap;
  private readonly urls: { dataBase: string; apiBase: string | undefined };
  /** Called once when the published data was rebuilt (TransitEngineOptions.onRebuilt). */
  private readonly onRebuilt: (() => void) | undefined;
  private rebuilt = false;
  /**
   * Live dispatch, one poll per rail network a loaded feed runs on (GET /networks/<id>/live/dispatch),
   * with the versions it last handed on, for a feed on it loaded later.
   */
  private readonly dispatchPolls = new Map<
    string,
    { poll: LivePoller; versions: LiveDispatchVersions | undefined }
  >();
  private readonly vehicles: VehicleLayer;
  /** The trails vehicles leave while Route lines is "trace". */
  private readonly trace: TraceLayer;
  private readonly debug: boolean;
  /** The feed whose zone the time bar shows (`pickClockFeed`). */
  private clockFeed: string;
  /** When the time bar's zone last changed to another UTC offset (Date.now()). */
  private zoneChangedAt: number | undefined;
  /** The loaded feeds with stops in view (`pickPrimary`). */
  private feedsInView: readonly string[] = [];
  /** A slider drag is under way: the time bar's zone doesn't change until it ends. */
  private scrubbing = false;
  private theme: Theme;
  private hiddenGroups: Set<RouteGroup>;
  /** Every feed's routes whose every group is hidden (`routeId`s, from each slot's `hidden`). */
  private hidden: ReadonlySet<string> = new Set();
  /** Every feed's route groups, by `routeId`, and the slots' maps they were merged from. */
  private groups:
    | {
        from: readonly ReadonlyMap<string, readonly RouteGroup[]>[];
        merged: ReadonlyMap<string, readonly RouteGroup[]>;
      }
    | undefined;
  private showBrandColors: boolean;
  private showStops: boolean;
  private showStreets: boolean;
  /** Basemap layers the engine hid (streets and labels), to show again. */
  private hiddenBasemap: string[] = [];
  private vehicleChoice: VehicleChoice;
  private routeLines: RouteLinesChoice;
  private busFrequency: FrequencyWindow;
  /** The selected vehicle: its feed and id. */
  private selected: { feed: string; id: string } | undefined;
  /** The selected vehicle's route (`routeId`), once seen: computed even while its route is hidden. */
  private selectedRoute: string | undefined;
  private place: Place | undefined;
  private pick: PickMenu | undefined;
  /** When something was selected: bring it into view once its card is up (performance.now()). */
  private revealAt: number | undefined;
  /** A vehicle the URL selected: bring it into view once it's found (its feed may be loaded only for it). */
  private revealSelected = false;
  /** The time bus frequencies are shown for (FREQUENCY_INTERVAL_MS), and when it was set (performance.now()). */
  private frequencyAt: { t: number; at: number } | undefined;
  private following = false;
  /** When the ease that starts (or re-aims) follow ends (performance.now()). */
  private followEaseEnds = 0;
  /** When the camera last moved (performance.now()). */
  private lastCameraMove = 0;
  /** Follow ended: drop the map padding it set, once the map stops moving (a drag may be under way). */
  private clearPaddingPending = false;
  /** Screen edges covered by the host's chrome (cards, time bar), px: follow keeps clear of them. */
  private viewPadding = { top: 0, right: 0, bottom: 0, left: 0 };
  /** Whether the engine is shown (`setVisible`). */
  private visible = true;
  /** Layers hidden by `setVisible(false)`, to show again. */
  private hiddenLayers: string[] = [];
  /** A `?select=` key waiting for the plans and their places files (and while elsewhere, for a feed that has it). */
  private pendingSelect: string | undefined;
  /** A `?select=` key no feed shown has (TransitSnapshot.elsewhere). */
  private elsewhere: string | undefined;
  /** What `syncSharedStops` last worked out, and from which plans and places files. */
  private sharedFor:
    | {
        plans: ServicePlan[];
        places: (PlacesFile | undefined)[];
        owners: ReturnType<typeof sharedStopOwners>;
        copies: ReturnType<typeof sharedStopCopies>;
      }
    | undefined;
  /** The shared stops and hidden routes each feed's shared stops (`kept`) were last worked out for. */
  private keptFor: { shared: unknown; hidden: unknown } | undefined;
  /** The shared stops the stop ticks' merged frequency tiers were last written for. */
  private stopsMergedFor: unknown;
  /** False from a style swap until 'style.load': our layers are gone until then. */
  private styleReady = true;
  /** Every feed's vehicles at the time last computed. */
  private lastVehicles: VehicleState[] = [];
  /** Cards `open()` came through, for the back strip. */
  private readonly trail = new CardTrail<CardTarget>();
  private snapshot: TransitSnapshot;
  private listeners = new Set<() => void>();
  private lastPublish = 0;
  /** Something the snapshot shows changed: publish it this frame. */
  private dirty = true;
  /** Something vehicles depend on changed since they were last computed (see frame()). */
  private inputsChanged = true;
  /** The zoom every vehicle was last computed at. */
  private computedZoom = NaN;
  /** Each feed's vehicles of each kind as last computed, and when (`computeVehicles`). */
  private computed = new Map<
    string,
    Partial<Record<VehicleKind, { out: FeedVehicles; t: number; at: number }>>
  >();
  /** Per feed and kind of vehicle: the fastest any is set to move (m/s, `maxSpeedOf`). */
  private maxSpeeds = new Map<string, number>();
  /** The area vehicles were last worked out for (CULL_MARGIN), or undefined for everywhere. */
  private cullArea: Bounds | undefined;
  /** The routes worked out wherever they are, last time (`routeId`s, joined): a change republishes cards. */
  private keptRoutes = "";
  private lastCoverageUpdate = 0;
  private coverage: [number, number][] = [];
  private lastUrlWrite = 0;
  private urlTimer: ReturnType<typeof setTimeout> | undefined;
  private raf = 0;
  private disposed = false;
  private cleanups: (() => void)[] = [];

  /**
   * An engine for these feeds: their manifests (small: where each runs, and its versions) are
   * loaded now, and each feed's plans once it's in view. A feed whose manifest fails to load is
   * left out; with none, this fails.
   */
  static async create(
    map: MlMap,
    opts: TransitEngineOptions,
  ): Promise<TransitEngine> {
    if (!opts.feeds.length) throw new Error("The engine shows no feeds");
    const loaded = await Promise.all(
      opts.feeds.map((config) =>
        PlanStore.manifest(opts.dataBase, config).then(
          (m) => ({ config, m }),
          (e: unknown) => {
            // A feed's missing data only leaves it out.
            console.error(e);
            return undefined;
          },
        ),
      ),
    );
    const feeds = loaded.filter((x) => x !== undefined);
    if (!feeds.length)
      throw new Error('No timetable data. Run "npm run data" first.');
    return new TransitEngine(
      map,
      feeds.map(({ config, m }) => ({
        config,
        manifest: m,
        coverage: m.coverage,
        slot: undefined,
        unsubscribe: undefined,
        leftAt: undefined,
      })),
      opts,
    );
  }

  private constructor(
    map: MlMap,
    feeds: readonly FeedEntry[],
    opts: TransitEngineOptions,
  ) {
    this.map = map;
    this.feeds = feeds;
    this.urls = { dataBase: opts.dataBase, apiBase: opts.apiBase };
    this.onRebuilt = opts.onRebuilt;
    // The feed at the map's centre, until the view or a card says otherwise (pickClockFeed).
    this.clockFeed = this.centreFeed() ?? opts.feeds[0]!.feed.id;
    this.theme = opts.theme;
    this.debug = opts.debug ?? false;
    const range = this.range();
    if (!range)
      throw new Error(
        'The timetable manifest lists no feeds. Run "npm run data".',
      );

    const url = opts.initial ?? readUrl();
    // Without a time in the URL: live.
    this.clock = new Clock(url.t);
    this.clock.setBounds(range[0], range[1]);
    if (url.t === undefined && (Date.now() < range[0] || Date.now() > range[1]))
      this.clock.seek(range[0] + 8 * 3600_000);
    if (url.rate !== undefined) this.clock.setRate(url.rate);
    if (url.paused) this.clock.pause();
    // A vehicle is selected at once; a place once its plan (and places file) is in.
    this.selected = url.select ? this.vehicleOf(url.select) : undefined;
    if (this.selected === undefined) this.pendingSelect = url.select;
    this.revealSelected = this.selected !== undefined;
    this.hiddenGroups = new Set(
      loadPref<string[]>("hiddenGroups", []).filter((g): g is RouteGroup =>
        ROUTE_GROUPS.includes(g as RouteGroup),
      ),
    );
    this.showBrandColors = loadPref("showBrandColors", true);
    this.showStops = loadPref("showStops", true);
    this.showStreets = loadPref("showStreets", true);
    this.vehicleChoice = oneOf(VEHICLE_CHOICES, loadPref("vehicles", "all"));
    this.routeLines = oneOf(ROUTE_LINES_CHOICES, loadPref("routeLines", "on"));
    this.busFrequency =
      loadPref<string>("busFrequency", "day") === "now" ? "now" : "day";

    // Vehicles are sized for the first feed's kinematics, and recomputed for the fastest of any.
    this.vehicles = new VehicleLayer(map, opts.feeds[0]!.kinematics.sizing);
    this.vehicles.selected = this.selected;
    this.vehicles.byMode = this.routeLines !== "on";
    this.trace = new TraceLayer(map);
    this.snapshot = this.buildSnapshot(this.clock.now());

    const onStyleLoad = () => {
      this.styleReady = true;
      for (const slot of this.slots) slot.ferryPair = undefined;
      // A new style has every basemap layer shown.
      this.hiddenBasemap = [];
      this.syncBasemap();
      this.syncStatic(true);
    };
    // A new style (theme switch) replaces our sources and layers: wait for it to load. Only a new
    // style starting to load says so: 'styledata' also follows every layer change (the overview's,
    // a previous engine's removal), and while any tiles load the style doesn't count as loaded, so
    // a new engine still waiting for its plan would wait for a style.load that never comes.
    const onStyleLoading = () => {
      this.styleReady = false;
    };
    const onClick = (e: {
      point: { x: number; y: number };
      originalEvent: MouseEvent;
    }) => {
      if (!this.visible) return;
      // Near several things: ask which (packages/transit-map/README.md#tap-menu).
      const choices = this.choicesAt(e.point.x, e.point.y);
      if (choices.length > 1) {
        this.pick = {
          x: e.originalEvent.clientX,
          y: e.originalEvent.clientY,
          choices,
        };
        this.publish();
        return;
      }
      const v = this.vehicles.pickAt(e.point.x, e.point.y);
      if (v) {
        this.select(vehicleId(v), {
          follow: Math.abs(this.clock.rate) <= FOLLOW_MAX_RATE,
        });
        return;
      }
      const place = this.placeAt(e.point.x, e.point.y);
      if (place) this.selectPlace(place);
      else this.select(undefined);
    };
    // Dragging the map takes the camera back; zooming doesn't. Either closes a tap's menu.
    const onGesture = () => this.dismissPick();
    const onDragStart = () => {
      this.dismissPick();
      if (!this.following) return;
      this.setFollow(false);
      this.publish();
    };
    const onMouseMove = (e: { point: { x: number; y: number } }) => {
      if (!this.visible) return;
      map.getCanvas().style.cursor =
        (
          this.vehicles.pickAt(e.point.x, e.point.y)
          || this.placeAt(e.point.x, e.point.y)
        ) ?
          "pointer"
        : "";
    };
    // A source loading tiles fires sourcedata; one showing tiles it already had may not: idle
    // catches those.
    const onSourceData = (e: { sourceId?: string }) => {
      if (!this.visible) return;
      let changed = false;
      for (const slot of this.slots) {
        const source = slot.ids.lines;
        if (
          slot.linesReady
          || (e.sourceId !== undefined && e.sourceId !== source)
          || !map.getSource(source)
          || !map.isSourceLoaded(source)
        )
          continue;
        slot.linesReady = changed = true;
      }
      if (changed) this.publish();
    };
    map.on("sourcedata", onSourceData);
    const onIdle = () => onSourceData({});
    map.on("idle", onIdle);
    map.on("style.load", onStyleLoad);
    map.on("styledataloading", onStyleLoading);
    map.on("click", onClick);
    map.on("mousemove", onMouseMove);
    const onMove = () => {
      this.lastCameraMove = performance.now();
    };
    // Feeds load and unload as the view settles.
    const onMoveEnd = () => this.syncFeeds();
    map.on("moveend", onMoveEnd);
    map.on("dragstart", onDragStart);
    map.on("zoomstart", onGesture);
    map.on("rotatestart", onGesture);
    map.on("move", onMove);
    this.cleanups.push(() => {
      map.off("dragstart", onDragStart);
      map.off("zoomstart", onGesture);
      map.off("rotatestart", onGesture);
      map.off("move", onMove);
      map.off("moveend", onMoveEnd);
      map.off("sourcedata", onSourceData);
      map.off("idle", onIdle);
      map.off("style.load", onStyleLoad);
      map.off("styledataloading", onStyleLoading);
      map.off("click", onClick);
      map.off("mousemove", onMouseMove);
      map.getCanvas().style.cursor = "";
    });

    this.cleanups.push(
      this.clock.subscribe(() => {
        this.invalidate();
        this.writeUrlSoon();
      }),
    );

    // Back from a hidden tab or a sleep: live data now, not when the held-back timers fire (#181).
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      for (const slot of this.slots) slot.live.pollNow();
      for (const d of this.dispatchPolls.values()) d.poll.pollNow();
    };
    document.addEventListener("visibilitychange", onVisible);
    this.cleanups.push(() =>
      document.removeEventListener("visibilitychange", onVisible),
    );

    this.syncFeeds();
    this.raf = requestAnimationFrame(this.frame);
    this.resolveSelection();
    // Drop a `?select=` that isn't a feature key (an old link's form), now rather than at the first
    // change.
    this.writeUrl();
  }

  // --- controls ---

  toggle(): void {
    this.clock.toggle();
  }

  setRate(rate: number): void {
    this.clock.setRate(rate);
  }

  // A jump in time starts the trails again.
  goLive(): void {
    this.clock.goLive();
    this.trace.clear();
  }

  /** Seek to t: scrubbing, so the day's recorded buses start loading. */
  seek(t: number): void {
    this.clock.seek(t);
    this.trace.clear();
    for (const slot of this.slots) slot.rt.prefetchDay();
  }

  /** Jump to another service date at the same time of day. */
  seekDate(date: ServiceDate): void {
    const last = this.dateRange()?.[1];
    if (last !== undefined && date > last) date = last;
    const t = this.clock.now();
    const sec = (t - this.dayStart(this.displayDate(t))) / 1000;
    this.clock.seek(this.dayStart(date) + sec * 1000);
    this.trace.clear();
  }

  /** A slider drag starts or ends: the time bar's zone holds still during one. */
  setScrubbing(on: boolean): void {
    if (on === this.scrubbing) return;
    this.scrubbing = on;
    if (!on) this.pickClockFeed();
  }

  /** Seconds since the start of the displayed service day (the slider's value). */
  seekServiceSeconds(sec: number): void {
    const d = this.displayDate(this.clock.now());
    this.seek(this.dayStart(d) + sec * 1000);
  }

  /** Show or hide a group's routes (a route in another group that's shown stays drawn). */
  setGroupShown(group: RouteGroup, shown: boolean): void {
    this.hiddenGroups = new Set(this.hiddenGroups); // a new identity for the snapshot
    if (shown) this.hiddenGroups.delete(group);
    else this.hiddenGroups.add(group);
    savePref("hiddenGroups", [...this.hiddenGroups]);
    this.syncHidden();
    this.publish();
  }

  /**
   * Draw routes with their own colour (rail, ferries, the 99 B-Line, RapidBus) in it, or colour
   * every route by frequency, as the bus corridors are.
   */
  setBrandColors(on: boolean): void {
    this.showBrandColors = on;
    savePref("showBrandColors", on);
    if (this.styleReady) applyBrandColors(this.map, on);
    for (const slot of this.slots) slot.invalidateRouteColors();
    this.invalidate();
    this.publish();
  }

  /** Work out the hidden routes again (the groups or a shown plan changed), and filter the map's lines. */
  private syncHidden(): void {
    for (const slot of this.slots)
      slot.syncHidden(
        this.hiddenGroups,
        this.styleReady ? this.map : undefined,
      );
    this.mergeHidden();
  }

  /** Every feed's hidden routes as `routeId`s, a new set only when they changed. */
  private mergeHidden(): void {
    const hidden = new Set(
      this.slots.flatMap((s) => [...s.hidden].map((k) => feedKey(s.feed, k))),
    );
    if (
      hidden.size !== this.hidden.size
      || [...hidden].some((k) => !this.hidden.has(k))
    )
      this.hidden = hidden;
  }

  /** Every feed's route groups by `routeId`, the same map while no feed's changed. */
  private groupsOf(): ReadonlyMap<string, readonly RouteGroup[]> {
    const from = this.slots.flatMap((s) =>
      s.shown ? [s.groupsOf(s.shown)] : [],
    );
    const was = this.groups;
    if (
      was
      && was.from.length === from.length
      && was.from.every((g, i) => g === from[i])
    )
      return was.merged;
    const merged = new Map<string, readonly RouteGroup[]>();
    for (const slot of this.slots)
      if (slot.shown)
        for (const [key, groups] of slot.groupsOf(slot.shown))
          merged.set(feedKey(slot.feed, key), groups);
    this.groups = { from, merged };
    return merged;
  }

  setStopsShown(shown: boolean): void {
    this.showStops = shown;
    savePref("showStops", shown);
    this.syncStops();
    this.publish();
  }

  /** Stations and stops are drawn only with the route lines, and then as the viewer chose. */
  private stopsShown(): boolean {
    return this.showStops && this.routeLines === "on";
  }

  private syncStops(): void {
    if (!this.styleReady) return;
    for (const slot of this.slots)
      applyStopsVisibility(this.map, slot.ids, this.stopsShown());
  }

  /** Show or hide the basemap's streets and labels (while route lines are off or traced). */
  setStreetsShown(shown: boolean): void {
    this.showStreets = shown;
    savePref("showStreets", shown);
    this.syncBasemap();
    this.publish();
  }

  /**
   * The basemap's streets and labels are hidden while the engine is shown with route lines off or
   * traced and the viewer turned them off; otherwise those the engine hid are shown again.
   */
  private syncBasemap(): void {
    const { map } = this;
    if (!this.styleReady) return;
    const hide =
      this.visible
      && !this.disposed
      && this.routeLines !== "on"
      && !this.showStreets;
    if (!hide) {
      for (const id of this.hiddenBasemap)
        if (map.getLayer(id))
          map.setLayoutProperty(id, "visibility", "visible");
      this.hiddenBasemap = [];
      return;
    }
    if (this.hiddenBasemap.length) return;
    for (const layer of map.getStyle()?.layers ?? [])
      if (
        isStreetOrLabelLayer(layer)
        && map.getLayoutProperty(layer.id, "visibility") !== "none"
      ) {
        this.hiddenBasemap.push(layer.id);
        map.setLayoutProperty(layer.id, "visibility", "none");
      }
  }

  /** What bus corridors and stops are coloured by: the hour from the shown time, or the day's average. */
  setBusFrequency(window: FrequencyWindow): void {
    this.busFrequency = window;
    savePref("busFrequency", window);
    this.publish();
  }

  /** Draw no vehicles, only those with real positions (observed or interpolated), or every one. */
  setVehicles(choice: VehicleChoice): void {
    this.vehicleChoice = choice;
    savePref("vehicles", choice);
    this.inputsChanged = true;
    this.publish();
  }

  /**
   * Draw the route lines, or hide them, or hide them while vehicles in view leave trails (which
   * start afresh each time Trace is chosen).
   */
  setRouteLines(choice: RouteLinesChoice): void {
    if (choice === this.routeLines) return;
    this.routeLines = choice;
    savePref("routeLines", choice);
    this.trace.clear();
    // Tiles aren't loaded for hidden layers: the lines in view load again from now on.
    if (choice === "on") for (const slot of this.slots) slot.linesReady = false;
    if (this.visible && this.styleReady)
      for (const slot of this.slots)
        applyLineVisibility(this.map, slot.ids.layer, choice === "on");
    this.syncStops();
    this.syncBasemap();
    this.vehicles.byMode = choice !== "on";
    this.attachVehicles();
    this.inputsChanged = true;
    this.publish();
  }

  /** Whether a vehicle the filters leave is drawn as the Vehicles choice says. */
  private vehicleShown(v: VehicleState): boolean {
    return (
      this.vehicleChoice === "all"
      || (this.vehicleChoice === "live" && v.provenance !== "estimated")
    );
  }

  /**
   * Select what a key names, as `?select=` does: at once where a loaded feed has it, else it's
   * `elsewhere` until one does. For the host to name the feature the resolver found for a ref no
   * plan has (`osm-node:<id>` → its stop's ID).
   */
  selectKey(key: string): void {
    this.pendingSelect = key;
    this.elsewhere = undefined;
    this.resolveSelection();
  }

  /**
   * Select a vehicle (by `vehicleId`, or none). A new selection follows it only when asked (easing
   * over from the one followed before); closing, or choosing another vehicle without asking, stops
   * following. Forgets the cards `open()` came through.
   */
  select(id: string | undefined, opts?: { follow?: boolean }): void {
    this.trail.clear();
    this.selectVehicle(id, opts);
  }

  /** Take one of the tap menu's choices (`snapshot.pick`). */
  choose(choice: PickChoice): void {
    this.pick = undefined;
    if (choice.kind === "vehicle")
      this.select(choice.id, {
        follow: Math.abs(this.clock.rate) <= FOLLOW_MAX_RATE,
      });
    else this.selectPlace(choice.place);
  }

  /** Close the tap menu without choosing. */
  dismissPick(): void {
    if (!this.pick) return;
    this.pick = undefined;
    this.publish();
  }

  /** Open a station's or stop's card (closing any vehicle's), forgetting the cards `open()` came through. */
  selectPlace(place: Place): void {
    this.trail.clear();
    this.showPlace(place);
  }

  /**
   * Open another card from the one showing (a station's departure → its route, bay or vehicle), so
   * its back strip returns here; `from` is this card's title for that strip. A vehicle opened this
   * way is followed under the same rule as tapping it (apps/web/README.md#cross-references).
   */
  open(target: CardTarget, from: string): void {
    const here: CardTarget | undefined =
      this.selected ? { vehicle: this.selectedId! }
      : this.place ? { place: this.place }
      : undefined;
    if (here) this.trail.push(here, from);
    this.show(target);
    // A combined route can start well before the stop it was opened from.
    if ("place" in target && target.place.kind === "shared")
      this.locateSelected();
  }

  /** Back to the card the showing one was opened from. */
  back(): void {
    const prev = this.trail.pop();
    if (prev) this.show(prev);
  }

  private show(target: CardTarget): void {
    if ("place" in target) this.showPlace(target.place);
    else
      this.selectVehicle(target.vehicle, {
        follow: Math.abs(this.clock.rate) <= FOLLOW_MAX_RATE,
      });
  }

  /** The selected vehicle's `vehicleId`. */
  private get selectedId(): string | undefined {
    return this.selected && feedKey(this.selected.feed, this.selected.id);
  }

  /** Whether a vehicle is the selected one. */
  private isSelected(v: VehicleState): boolean {
    const s = this.selected;
    return s !== undefined && v.id === s.id && v.feed === s.feed;
  }

  /** The selected vehicle, if it was computed at the time last shown. */
  private selectedVehicle(): VehicleState | undefined {
    return this.selected && this.lastVehicles.find((v) => this.isSelected(v));
  }

  private selectVehicle(
    id: string | undefined,
    opts?: { follow?: boolean },
  ): void {
    const changed = id !== this.selectedId;
    const ref = id === undefined ? undefined : splitFeedKey(id);
    const selected = ref && { feed: ref.feed, id: ref.key };
    if (changed) {
      const v =
        selected
        && this.lastVehicles.find(
          (x) => x.id === selected.id && x.feed === selected.feed,
        );
      this.selectedRoute =
        v ? routeId({ feed: v.feed, key: v.routeKey }) : undefined;
    }
    const follow =
      changed ?
        selected !== undefined && (opts?.follow ?? false)
      : this.following;
    if (selected !== undefined && changed && !follow)
      this.revealAt = performance.now() + REVEAL_DELAY_MS;
    this.selected = this.vehicles.selected = selected;
    // Already following: ease to the new vehicle rather than letting keepCentred jump there.
    if (changed && follow && this.following)
      this.easeToFollowed(FOLLOW_START_MS);
    else if (changed) this.setFollow(follow);
    this.place = undefined;
    this.pick = undefined;
    this.pendingSelect = this.elsewhere = undefined;
    this.revealSelected = false;
    this.syncPlaceHighlight();
    this.pickClockFeed();
    this.writeUrl();
    this.publish();
  }

  private showPlace(place: Place): void {
    place = this.drawnStop(place);
    this.pendingSelect = this.elsewhere = undefined;
    this.revealSelected = false;
    this.selected = this.vehicles.selected = undefined;
    this.selectedRoute = undefined;
    this.setFollow(false);
    this.place = place;
    this.pick = undefined;
    this.revealAt = performance.now() + REVEAL_DELAY_MS;
    this.syncPlaceHighlight();
    this.pickClockFeed();
    this.writeUrl();
    this.publish();
  }

  /**
   * The loaded feed whose single values the snapshot shows (its real-time badge, slider shading
   * and service label): the one with the most stops in view (`pickPrimary`).
   */
  private get primary(): FeedSlot | undefined {
    return this.slots.find((s) => s.feed === this.primaryFeed) ?? this.slots[0];
  }

  /** The loaded feed with the most stops in view, the first loaded on a tie (or with none in view). */
  private pickPrimary(): void {
    const view = this.view;
    let best: { feed: string; n: number } | undefined;
    for (const slot of this.slots) {
      let n = 0;
      if (view)
        for (const stop of slot.shown?.plan.stops ?? [])
          if (contains(view, stop.lon, stop.lat)) n++;
      if (!best || n > best.n) best = { feed: slot.feed, n };
    }
    const inView = this.slots
      .filter((slot) =>
        (slot.shown?.plan.stops ?? []).some(
          (stop) => view && contains(view, stop.lon, stop.lat),
        ),
      )
      .map((slot) => slot.feed);
    if (inView.join() !== this.feedsInView.join()) {
      this.feedsInView = inView;
      this.dirty = true;
    }
    if (best?.feed !== this.primaryFeed) {
      this.primaryFeed = best?.feed;
      this.dirty = true;
    }
    this.pickClockFeed();
  }

  /** The time zone the clock's times and dates are shown in: the time bar's feed's. */
  private get tz(): string {
    return this.zoneOf(this.clockFeed);
  }

  private zoneOf(feed: string): string {
    return (this.feeds.find((f) => f.config.feed.id === feed) ?? this.feeds[0]!)
      .config.feed.timezone;
  }

  /**
   * The feed whose coverage holds the map's centre (the primary feed among several), else the
   * primary feed if it has stops in view.
   */
  private centreFeed(): string | undefined {
    const c = this.map.getCenter();
    const here = this.feeds
      .filter((f) => f.coverage && contains(f.coverage, c.lng, c.lat))
      .map((f) => f.config.feed.id);
    if (this.primaryFeed && here.includes(this.primaryFeed))
      return this.primaryFeed;
    if (here.length) return here[0];
    return this.primaryFeed && this.feedsInView.includes(this.primaryFeed) ?
        this.primaryFeed
      : undefined;
  }

  /**
   * The time bar's feed (packages/transit-map/README.md#time-zones): the open card's, else the one
   * at the map's centre. A feed in another zone (a different UTC offset at the shown time, whatever
   * the zones' names) takes over only once no feed in the current zone has stops in view, and never
   * during a slider drag. The instant stays: the shown time jumps, never the vehicles.
   */
  private pickClockFeed(): void {
    if (this.scrubbing) return;
    const t = this.clock.now();
    const offset = (feed: string) => tzOffsetMs(t, this.zoneOf(feed));
    const current = offset(this.clockFeed);
    let next = this.selected?.feed ?? this.place?.feed;
    if (next === undefined) {
      const centre = this.centreFeed();
      if (centre === undefined) return;
      const keep = this.feedsInView.some((f) => offset(f) === current);
      if (offset(centre) !== current && keep) return;
      next = centre;
    }
    if (next === this.clockFeed) return;
    this.clockFeed = next;
    if (offset(next) !== current) this.zoneChangedAt = Date.now();
    this.dirty = true;
    this.writeUrl();
  }

  /**
   * Load the feeds whose coverage the view (grown by FEED_MARGIN) overlaps, and the selected
   * vehicle's wherever it is, and unload those that left it FEED_UNLOAD_MS ago, or, past
   * MAX_FEEDS_LOADED, the ones that left it first; never the selection's feed
   * (packages/transit-map/README.md#feeds). Hidden, the engine only notes whether
   * any feed is in view.
   */
  private syncFeeds(): void {
    if (this.disposed) return;
    const { map } = this;
    const view = viewBounds(map);
    const near = grow(view, FEED_MARGIN);
    const was = this.view;
    this.view = view;
    this.near = near;
    this.lastFeedCheck = performance.now();
    const inCoverage = this.feeds.some((f) => overlaps(f.coverage, view));
    if (inCoverage !== this.snapshot.inCoverage) this.dirty = true;
    if (!this.visible) return;
    const now = performance.now();
    for (const f of this.feeds) {
      if (
        overlaps(f.coverage, near)
        || f.config.feed.id === this.selected?.feed
      ) {
        f.leftAt = undefined;
        if (!f.slot) this.loadFeed(f);
      } else if (f.slot) f.leftAt ??= now;
    }
    const held = new Set([this.selected?.feed, this.place?.feed]);
    const left = this.feeds
      .filter(
        (f) => f.slot && f.leftAt !== undefined && !held.has(f.config.feed.id),
      )
      .sort((a, b) => a.leftAt! - b.leftAt!);
    let loaded = this.slots.length;
    for (const f of left)
      if (now - f.leftAt! >= FEED_UNLOAD_MS || loaded > MAX_FEEDS_LOADED) {
        this.unloadFeed(f);
        loaded--;
      }
    if (was !== view) this.pickPrimary();
    this.resolveSelection();
  }

  /** Make a feed's slot, and draw and play it with the others. */
  private loadFeed(f: FeedEntry): void {
    const slot = new FeedSlot(f.config, f.manifest, this.urls);
    f.slot = slot;
    this.slots = this.feeds.flatMap((x) => (x.slot ? [x.slot] : []));
    const network = slot.config.rail?.network;
    if (network) {
      const dispatch = this.dispatchPollOf(network, slot);
      slot.store.setLiveDispatch(dispatch.versions);
    }
    const invalidate = () => this.invalidate();
    const offs = [
      slot.store.onChange(() => {
        if (slot.store.rebuilt) {
          if (!this.rebuilt) {
            this.rebuilt = true;
            this.writeUrl();
            this.onRebuilt?.();
          }
          return;
        }
        this.syncHubs(slot);
        this.syncStatic();
        slot.clearDescribers();
        this.resolveSelection();
        this.invalidate();
      }),
      slot.rt.onChange(invalidate),
      slot.ais.onChange(invalidate),
    ];
    f.unsubscribe = () => {
      for (const off of offs) off();
    };
    slot.loadTracks(() => {
      if (!this.disposed && f.slot === slot) this.syncStatic(slot);
    });
    // Only the new feed: forcing the others would clear their corridors' state (a flash).
    this.syncStatic(slot);
    this.mergeHidden();
    this.invalidate();
    this.dirty = true;
  }

  /** Remove a feed's slot: its layers, its polls and its vehicles. */
  private unloadFeed(f: FeedEntry): void {
    const slot = f.slot;
    if (!slot) return;
    f.unsubscribe?.();
    f.slot = f.unsubscribe = f.leftAt = undefined;
    slot.dispose(this.styleReady ? this.map : undefined);
    this.vehicles.dropFeed(slot.feed);
    this.slots = this.feeds.flatMap((x) => (x.slot ? [x.slot] : []));
    const network = slot.config.rail?.network;
    if (network && !this.slots.some((s) => s.config.rail?.network === network))
      this.dispatchPolls.get(network)?.poll.stop();
    this.lastVehicles = this.lastVehicles.filter((v) => v.feed !== slot.feed);
    this.computed.delete(slot.feed);
    this.mergeHidden();
    // Stops it drew for other feeds are theirs to draw again.
    this.syncSharedStops();
    this.pickPrimary();
    this.invalidate();
    this.dirty = true;
  }

  /**
   * A rail network's live dispatch poll, made when the first feed on it loads: it hands each new
   * response to every loaded feed on the network.
   */
  private dispatchPollOf(
    network: string,
    slot: FeedSlot,
  ): { poll: LivePoller; versions: LiveDispatchVersions | undefined } {
    let d = this.dispatchPolls.get(network);
    if (d) return d;
    const apiBase = this.urls.apiBase;
    const entry: {
      poll: LivePoller;
      versions: LiveDispatchVersions | undefined;
    } = {
      versions: undefined,
      poll: new LivePoller(
        apiBase
          && `${apiBase}networks/${encodeURIComponent(network)}/live/dispatch`,
        slot.config.rt,
        {
          onResponse: (r) => {
            entry.versions = sectionOf(r, "dispatch", "dispatch")?.versions;
            for (const s of this.slots)
              if (s.config.rail?.network === network)
                s.store.setLiveDispatch(entry.versions);
          },
          // Without live dispatch, the published patches still apply.
          onError: () => {},
          onStop: () => {},
        },
      ),
    };
    this.dispatchPolls.set(network, entry);
    d = entry;
    return d;
  }

  private slotOf(feed: string): FeedSlot | undefined {
    return this.slots.find((s) => s.feed === feed);
  }

  /** The service date shown for an instant, in the clock's time zone. */
  private displayDate(t: number): ServiceDate {
    return displayServiceDate(t, this.tz);
  }

  /** Epoch ms of a service date's reference point, in the clock's time zone. */
  private dayStart(date: ServiceDate): number {
    return serviceDayStart(date, this.tz);
  }

  /** Instants any feed has timetables for, from the first feed's first day to the last one's end. */
  private range(): [number, number] | undefined {
    const ranges = this.feeds.flatMap((f) => {
      const r = manifestInstants(f.manifest, f.config.feed.timezone);
      return r ? [r] : [];
    });
    if (!ranges.length) return undefined;
    return [
      Math.min(...ranges.map((r) => r[0])),
      Math.max(...ranges.map((r) => r[1])),
    ];
  }

  /**
   * The rendered features of the given layers (by name, every feed's) within `d` px of a screen
   * point, each with its feed's slot and its layer's name.
   */
  private featuresAt(
    x: number,
    y: number,
    d: number,
    names: readonly string[],
  ): {
    f: ReturnType<MlMap["queryRenderedFeatures"]>[number];
    slot: FeedSlot;
    name: string;
  }[] {
    const { map } = this;
    const layers = this.slots.flatMap((s) =>
      names.map((n) => s.ids.layer(n)).filter((id) => map.getLayer(id)),
    );
    if (!layers.length) return [];
    return map
      .queryRenderedFeatures(
        [
          [x - d, y - d],
          [x + d, y + d],
        ],
        { layers },
      )
      .flatMap((f) => {
        for (const slot of this.slots) {
          const name = slot.ids.nameOf(f.layer.id);
          if (name !== undefined) return [{ f, slot, name }];
        }
        return [];
      });
  }

  /** The station, exchange or stop drawn under a screen point, if any (stations win, then exchanges). */
  private placeAt(x: number, y: number): Place | undefined {
    const hits = this.featuresAt(x, y, PLACE_PICK_PX, PLACE_LAYERS);
    const station = hits.find((h) => h.name.startsWith("stations"));
    if (station)
      return {
        kind: "station",
        feed: station.slot.feed,
        id: String(station.f.properties["id"]),
      };
    const exchange = hits.find((h) => h.name.startsWith("exchanges"));
    if (exchange)
      return {
        kind: "exchange",
        feed: exchange.slot.feed,
        id: String(exchange.f.properties["id"]),
      };
    const stop = hits.find((h) => h.f.properties["stop"] !== undefined);
    if (stop)
      return {
        kind: "stop",
        feed: stop.slot.feed,
        id: String(stop.f.properties["stop"]),
      };
    return this.routesAt(x, y, PLACE_PICK_PX)[0];
  }

  /**
   * Everything a tap at a screen point might have meant, within the selected place's ring: stations,
   * exchanges, vehicles, stops and route lines, in that order. A stop is left out when its exchange or
   * station is in. A route line that a vehicle, station or stop in the list is on doesn't count
   * towards asking, so a tap on a bus or a stop along its route doesn't ask; once the menu is asked
   * for anyway, it's listed too.
   */
  private choicesAt(x: number, y: number): PickChoice[] {
    const { map } = this;
    if (!this.styleReady || !this.slots.some((s) => s.shown)) return [];
    const r = SELECTED_PLACE_RADIUS_PX;
    const near = (f: { geometry: GeoJSON.Geometry }) => {
      if (f.geometry.type !== "Point") return false;
      const [lon, lat] = f.geometry.coordinates;
      const p = map.project([lon!, lat!]);
      return Math.hypot(p.x - x, p.y - y) <= r;
    };
    /** Routes (`routeId`s) a vehicle, station or stop in the list is on. */
    const covered = new Set<string>();
    const vehicles: PickChoice[] = [];
    for (const v of this.vehicles.pickWithin(x, y, r)) {
      covered.add(feedKey(v.feed, v.routeKey));
      vehicles.push({
        kind: "vehicle",
        id: vehicleId(v),
        vehicle: v,
        route: this.slotOf(v.feed)?.shown?.routes.get(v.routeKey),
      });
    }
    const hits = this.featuresAt(x, y, r, PLACE_LAYERS).filter(
      (h) => NAME_LAYERS.has(h.name) || near(h.f),
    );
    const found = new Map<string, Place>();
    const keyOf = (p: Place) => `${p.kind}:${p.feed}:${p.id}`;
    for (const kind of ["station", "exchange", "stop"] as const)
      for (const { f, slot, name } of hits) {
        const id =
          kind === "station" ?
            name.startsWith("stations") ?
              f.properties["id"]
            : undefined
          : kind === "exchange" ?
            name.startsWith("exchanges") ?
              f.properties["id"]
            : undefined
          : f.properties["stop"];
        if (id === undefined) continue;
        const place: Place = { kind, feed: slot.feed, id: String(id) };
        found.set(keyOf(place), place);
        for (const k of String(f.properties["routes"] ?? "").split(","))
          if (k) covered.add(feedKey(slot.feed, k));
      }
    // A place two feeds serve is one card: the first feed's exchange of an ID, and no stop of any
    // feed's that the registry puts in a station or exchange listed.
    const placeIds = new Set<string>();
    for (const [k, place] of found) {
      if (place.kind !== "station" && place.kind !== "exchange") continue;
      const slot = this.slotOf(place.feed);
      const id = slot && this.featureIdOf(slot, place);
      if (id === undefined) continue;
      if (placeIds.has(id)) found.delete(k);
      placeIds.add(id);
    }
    const stopIds = new Set<string>();
    for (const [k, place] of found) {
      if (place.kind !== "stop") continue;
      const plan = this.slotOf(place.feed)?.shown?.plan;
      const parent = plan && placesOf(plan)?.parents[place.id];
      if (parent !== undefined && placeIds.has(parent)) found.delete(k);
      // A stop several feeds serve is one card (docs/DESIGN.md#shared-stops): the first feed's.
      const id = plan && stopFeatures(plan)?.idOf.get(place.id);
      if (id === undefined) continue;
      if (stopIds.has(id)) found.delete(k);
      stopIds.add(id);
    }
    // A station's or exchange's bays are on its card.
    for (const slot of this.slots) {
      if (!slot.shown) continue;
      const feed = slot.feed;
      for (const h of hubsOf(slot.shown.plan))
        if (
          found.has(keyOf({ kind: "exchange", feed, id: h.id }))
          || (h.station !== undefined
            && found.has(keyOf({ kind: "station", feed, id: h.station })))
        )
          for (const b of h.bays)
            found.delete(keyOf({ kind: "stop", feed, id: b }));
    }
    const routes = this.routesAt(x, y, r);
    const uncovered = routes.filter((p) => !covered.has(feedKey(p.feed, p.id)));
    const asks = vehicles.length + found.size + uncovered.length > 1;
    for (const place of asks ? routes : uncovered)
      found.set(keyOf(place), place);
    // Stations, exchanges, vehicles, stops, then routes, so the list's cut drops the least likely.
    const out: PickChoice[] = [];
    const add = (kinds: readonly Place["kind"][]) => {
      for (const place of found.values()) {
        if (!kinds.includes(place.kind)) continue;
        const pp = this.slotOf(place.feed)?.shown;
        const c = pp && placeChoice(pp, place);
        if (c) out.push(c);
      }
    };
    add(["station", "exchange"]);
    out.push(...vehicles);
    add(["stop", "route"]);
    return out.slice(0, MAX_PICK_CHOICES);
  }

  /** The route lines within `d` px of a screen point, topmost first, as places. */
  private routesAt(x: number, y: number, d: number): Place[] {
    const out = new Map<string, Place>();
    const add = (slot: FeedSlot, key: string) => {
      if (slot.shown?.routes.has(key) && !slot.hidden.has(key))
        out.set(feedKey(slot.feed, key), {
          kind: "route",
          feed: slot.feed,
          id: key,
        });
    };
    for (const { f, slot, name } of this.featuresAt(x, y, d, ROUTE_LAYERS)) {
      if (/^corridors(-overview)?(-idle)?$/.test(name)) {
        for (const key of slot.frequencyLayer?.routesOn(
          f.sourceLayer ?? PLAN_TILE_LAYERS.corridors,
          Number(f.id),
        ) ?? [])
          add(slot, key);
        continue;
      }
      // Corridors carry the route with its own colour drawn on them as feature state.
      const brand = name.endsWith("-brand") ? f.state["brand"] : undefined;
      if (name.endsWith("-brand") && !(typeof brand === "number" && brand >= 0))
        continue;
      const brands = slot.shown ? brandedRoutes(slot.shown.plan) : [];
      add(
        slot,
        typeof brand === "number" ?
          (brands[brand]?.key ?? "")
        : String(f.properties["route"] ?? f.properties["line"] ?? ""),
      );
    }
    return [...out.values()];
  }

  /** The selected place's feed's slot and shown plan. */
  private placeSlot(): FeedSlot | undefined {
    return this.place && this.slotOf(this.place.feed);
  }

  /** Where the selected place is, for its highlight and "Centre on map". */
  private placePoint(): [number, number] | undefined {
    const pp = this.placeSlot()?.shown;
    return pp && this.place ? placeLocation(pp, this.place) : undefined;
  }

  /** The route whose card is open (`routeId`), when the map draws it: the map dims every other route. */
  private focusRoute(): string | undefined {
    const place = this.place;
    if (place?.kind !== "route") return undefined;
    return this.placeSlot()?.shown?.routes.has(place.id) ?
        feedKey(place.feed, place.id)
      : undefined;
  }

  /**
   * What a feed's corridors focus on (packages/transit-map/README.md#route-focus): the route whose
   * card is open, or the combined route's stretch, when they're the feed's; ELSEWHERE when they're
   * another feed's.
   */
  private focusOf(slot: FeedSlot): Focus | undefined {
    const route = this.focusRoute();
    const place = this.place;
    if (route !== undefined)
      return place!.feed === slot.feed ? { route: place!.id } : ELSEWHERE;
    const info = this.segmentInfo();
    if (!info?.segment || !place) return undefined;
    return place.feed === slot.feed ?
        {
          key: place.id,
          routes: new Set(info.segment.routes),
          sources: info.sources,
          corridors: info.corridors,
          stops: info.stops,
        }
      : ELSEWHERE;
  }

  /**
   * Keep the open combined route's SkyTrain pieces and shape pieces marked (FeedSlot.syncRailFocus),
   * and no other feed's.
   */
  private syncRailFocus(): void {
    const info = this.segmentInfo();
    for (const slot of this.slots) {
      const mine = this.place?.feed === slot.feed;
      slot.syncRailFocus(
        this.map,
        mine ? info?.rail : undefined,
        mine ? info?.shapes : undefined,
      );
    }
  }

  private syncPlaceHighlight(): void {
    const route = this.focusRoute();
    const info = route === undefined ? this.segmentInfo() : undefined;
    const place = this.place;
    this.vehicles.focus =
      route !== undefined ?
        (v) => v.feed === place!.feed && v.routeKey === place!.id
      : info?.segment ? info.onSegment
      : undefined;
    if (!this.styleReady || this.disposed) return;
    const pp = this.placeSlot()?.shown;
    setSelectedPlace(
      this.map,
      pp && place ? placeMarker(pp, place) : undefined,
      firstFeedLayer(this.map, "stations"),
    );
    setFocus(
      this.map,
      route !== undefined ?
        {
          route,
          stops: this.drawnElsewhere(
            place!.feed,
            this.routeStops(place!.feed, place!.id),
          ),
        }
      : info?.segment ?
        {
          stops: [
            ...info.stopIds.map((id) => feedKey(place!.feed, id)),
            ...this.drawnElsewhere(place!.feed, info.stopIds),
          ],
        }
      : undefined,
    );
  }

  /** The open combined route in its feed (FeedSlot.segmentInfo). */
  private segmentInfo(): SegmentInfo | undefined {
    return this.place && this.placeSlot()?.segmentInfo(this.place);
  }

  /** Centre the map on the selected vehicle (or station or stop), in the part of the map the host's chrome leaves clear. */
  locateSelected(): void {
    if (this.place?.kind === "route") {
      this.fitRoute(this.place);
      return;
    }
    if (this.place?.kind === "shared") {
      const pp = this.placeSlot()?.shown;
      const segment = this.segmentInfo()?.segment;
      if (pp && segment)
        this.fitLines(
          segmentLines(pp.plan, segment, (s) => pp.shapeCum.get(s)),
        );
      return;
    }
    const v =
      this.selectedVehicle()
      ?? (() => {
        const at = this.placePoint();
        return at && { lon: at[0], lat: at[1] };
      })();
    if (v)
      this.map.easeTo({
        center: [v.lon, v.lat],
        zoom: Math.max(this.map.getZoom(), 15),
        ...(this.following ?
          { padding: this.viewPadding }
        : { offset: this.paddingOffset() }),
        duration: 600,
      });
  }

  /**
   * Where the middle of the visible area is, relative to the map's centre (net of any padding the
   * map already has). An offset rather than MapLibre's `padding`, which persists and shifts the
   * centre written to the URL: only follow sets the map's padding, while it lasts.
   */
  private paddingOffset(): [number, number] {
    const p = this.viewPadding;
    const m = this.mapPadding();
    return [
      (p.left - m.left - (p.right - m.right)) / 2,
      (p.top - m.top - (p.bottom - m.bottom)) / 2,
    ];
  }

  /** Fit a route's lines into the area the host's chrome leaves clear. */
  private fitRoute(route: Place): void {
    const plan = this.slotOf(route.feed)?.shown?.plan;
    if (!plan) return;
    this.fitLines(
      plan.patterns
        .filter((p) => p.route === route.id)
        .map((p) => (plan.shapes[p.shape] ?? []) as LonLat[]),
    );
  }

  /** Fit lines into the area the host's chrome leaves clear. */
  private fitLines(lines: readonly LonLat[][]): void {
    let [w, s, e, n] = [Infinity, Infinity, -Infinity, -Infinity];
    for (const line of lines)
      for (const [lon, lat] of line) {
        w = Math.min(w, lon);
        e = Math.max(e, lon);
        s = Math.min(s, lat);
        n = Math.max(n, lat);
      }
    if (!Number.isFinite(w)) return;
    const pad = this.viewPadding;
    const margin = 40;
    this.map.fitBounds(
      [
        [w, s],
        [e, n],
      ],
      {
        padding: {
          top: pad.top + margin,
          right: pad.right + margin,
          bottom: pad.bottom + margin,
          left: pad.left + margin,
        },
        duration: 600,
      },
    );
  }

  /**
   * A route's hourly frequency for each kind of day in its feed's shown plan, the shown date's kind
   * first (cached: it doesn't change with the time).
   */
  routeDays(route: Pick<PlanRoute, "feed" | "key">): RouteDay[] {
    return (
      this.slotOf(route.feed)?.routeDays(route.key, this.clock.now()) ?? []
    );
  }

  /**
   * The open combined route's hourly frequency (its buses leaving its start) for each kind of day in
   * its feed's shown plan, the shown date's kind first, as `routeDays`.
   */
  sharedDays(): RouteDay[] {
    const info = this.segmentInfo();
    return (info && this.placeSlot()?.sharedDays(info, this.clock.now())) ?? [];
  }

  /**
   * A route's weekday figure (minutes, `PlanRoute.weekdayWait`: a bus at least every that many
   * minutes for two thirds of the day on regular weekdays, as the map's "Day" bus frequency), worked out here for a plan
   * published without it; undefined when it doesn't run then.
   */
  dayWait(route: Pick<PlanRoute, "feed" | "key">): number | undefined {
    const slot = this.slotOf(route.feed);
    return slot?.shown && slot.dayWait(slot.shown, route.key);
  }

  /** Keep the selected vehicle at the centre of the view (or stop). */
  setFollowing(on: boolean): void {
    this.setFollow(on && this.selected !== undefined);
    if (this.following) this.locateSelected();
    this.publish();
  }

  /**
   * Start or stop following (apps/web/README.md#follow). While following, the map's padding is the
   * area the host's chrome leaves clear, so its centre is the visible centre, where the vehicle is
   * held; scroll and pinch zoom go around that centre instead of the pointer, and every frame of
   * them is re-centred on the vehicle (holdFollowed), so zooming keeps the vehicle where it is.
   */
  private setFollow(on: boolean): void {
    if (on === this.following) return;
    this.following = on;
    const { map } = this;
    const around = on ? { around: "center" as const } : undefined;
    if (map.scrollZoom.isEnabled()) map.scrollZoom.enable(around);
    if (map.touchZoomRotate.isEnabled()) map.touchZoomRotate.enable(around);
    map.setTransformCameraUpdate(on ? this.holdFollowed : null);
    if (on) {
      this.clearPaddingPending = false;
      this.easeToFollowed(FOLLOW_START_MS);
    } else this.clearPaddingPending = true;
  }

  /**
   * While following, a zoom gesture's camera updates are centred on the vehicle as it moves:
   * keepCentred can't jumpTo during one without cancelling it, so it would drift off and jump back
   * when the gesture ends. Eases (ours, keyboard zoom) are left alone.
   */
  private readonly holdFollowed = (): { center?: LngLat } => {
    const { map } = this;
    if (!map.scrollZoom.isActive() && !map.touchZoomRotate.isActive())
      return {};
    const v = this.selectedVehicle();
    return v ? { center: new LngLat(v.lon, v.lat) } : {};
  };

  /**
   * A scroll zoom has stopped changing the camera but is still under way: MapLibre ends it 200 ms
   * after its last frame (ScrollZoomHandler's finish timeout), with no camera updates for
   * holdFollowed to centre meanwhile. Cutting that short with a jumpTo loses nothing; a pinch is
   * left alone, since the fingers may still be down.
   */
  private scrollZoomSettled(): boolean {
    const { map } = this;
    return (
      map.scrollZoom.isActive()
      && !map.touchZoomRotate.isActive()
      && performance.now() - this.lastCameraMove > SCROLL_ZOOM_SETTLED_MS
    );
  }

  /** Ease the followed vehicle to the centre of the area the host's chrome leaves clear. */
  private easeToFollowed(duration: number): void {
    const v = this.selectedVehicle();
    if (!v) return;
    this.followEaseEnds = performance.now() + duration;
    this.map.easeTo({
      center: [v.lon, v.lat],
      padding: this.viewPadding,
      duration,
    });
  }

  /** The map's current padding, every side defined. */
  private mapPadding(): {
    top: number;
    right: number;
    bottom: number;
    left: number;
  } {
    const p = this.map.getPadding();
    return {
      top: p.top ?? 0,
      right: p.right ?? 0,
      bottom: p.bottom ?? 0,
      left: p.left ?? 0,
    };
  }

  /** Remove the map's padding without moving what's on screen. */
  private clearMapPadding(): void {
    const { map } = this;
    const pad = this.mapPadding();
    if (pad.top || pad.right || pad.bottom || pad.left) {
      const canvas = map.getCanvas();
      map.jumpTo({
        center: map.unproject([
          canvas.clientWidth / 2,
          canvas.clientHeight / 2,
        ]),
        padding: { top: 0, right: 0, bottom: 0, left: 0 },
      });
    }
    this.clearPaddingPending = false;
  }

  /**
   * The screen edges the host's chrome covers (px), so follow and centre keep clear of them. While
   * following, a change (a vehicle's card opening as follow starts, or resizing) eases to the new
   * centre, re-aiming the follow-start ease if it's still going, rather than leaving keepCentred to
   * jump there. Not during a user's zoom: easeTo would cancel it (keepCentred catches up after).
   */
  setViewPadding(p: {
    top: number;
    right: number;
    bottom: number;
    left: number;
  }): void {
    const old = this.viewPadding;
    this.viewPadding = p;
    if (
      !this.following
      || (p.top === old.top
        && p.right === old.right
        && p.bottom === old.bottom
        && p.left === old.left)
    )
      return;
    const left = this.followEaseEnds - performance.now();
    if (left > 0 || !this.map.isMoving())
      this.easeToFollowed(Math.max(left, PADDING_EASE_MS));
  }

  /**
   * Follow: hold the vehicle exactly at the centre of the visible area, every frame. Not while the
   * map is moving (an ease, or the user zooming: holdFollowed centres those frames), because jumpTo
   * would cancel it.
   */
  private keepCentred(): void {
    const { map } = this;
    const v = this.selectedVehicle();
    if (!v) return; // between trips or out of service: wait for it
    if (map.isMoving() && !this.scrollZoomSettled()) return;
    const want = this.viewPadding;
    const have = this.mapPadding();
    const at = map.project([v.lon, v.lat]);
    const centre = map.project(map.getCenter());
    if (
      want.top === have.top
      && want.right === have.right
      && want.bottom === have.bottom
      && want.left === have.left
      && Math.hypot(at.x - centre.x, at.y - centre.y) < 0.25
    )
      return;
    map.jumpTo({ center: [v.lon, v.lat], padding: want });
  }

  /** Pan so a point is clear of the host's chrome, if it's near or under it. */
  private keepPointInView(v: { lon: number; lat: number }): void {
    const { map } = this;
    if (map.isMoving()) return;
    const { width, height } = map.getCanvas().getBoundingClientRect();
    const p = this.viewPadding;
    const w = width - p.left - p.right;
    const h = height - p.top - p.bottom;
    if (w <= 0 || h <= 0) return;
    const pt = map.project([v.lon, v.lat]);
    const mx = w * REVEAL_EDGE_FRACTION;
    const my = h * REVEAL_EDGE_FRACTION;
    if (
      pt.x < p.left + mx
      || pt.x > width - p.right - mx
      || pt.y < p.top + my
      || pt.y > height - p.bottom - my
    )
      map.easeTo({
        center: [v.lon, v.lat],
        offset: this.paddingOffset(),
        duration: REVEAL_PAN_MS,
      });
  }

  /**
   * Colours for a theme. Call before the host swaps the basemap style: the engine re-adds its
   * layers, in the new colours, when the new style loads.
   */
  setTheme(theme: Theme): void {
    this.theme = theme;
  }

  // --- snapshot store (useSyncExternalStore) ---

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  getSnapshot = (): TransitSnapshot => this.snapshot;

  /**
   * Hide the engine (its layers, vehicles, taps) and pause it (no frames, no live polling), or show
   * it again as it was: a host keeps the engine while zoomed out, to show it again at
   * once when zoomed back in (apps/web/README.md#transit-mode). The clock keeps its time.
   */
  setVisible(visible: boolean): void {
    if (visible === this.visible || this.disposed) return;
    this.visible = visible;
    const { map } = this;
    if (!visible) {
      cancelAnimationFrame(this.raf);
      this.stopLive();
      this.setFollow(false);
      // Vehicles are sized for the zoom they were computed at: none are kept to be drawn, for a
      // frame, at another when shown again.
      this.vehicles.update([], this.theme === "dark");
      this.vehicles.detach();
      this.trace.detach();
      this.syncBasemap();
      this.hiddenLayers = [];
      const sources = this.sources();
      for (const layer of map.getStyle()?.layers ?? [])
        if (
          "source" in layer
          && sources.includes(layer.source)
          && map.getLayoutProperty(layer.id, "visibility") !== "none"
        ) {
          this.hiddenLayers.push(layer.id);
          map.setLayoutProperty(layer.id, "visibility", "none");
        }
      return;
    }
    for (const id of this.hiddenLayers)
      if (map.getLayer(id)) map.setLayoutProperty(id, "visibility", "visible");
    this.hiddenLayers = [];
    this.syncBasemap();
    // Feeds that came into view while hidden.
    this.syncFeeds();
    // Its tiles in the new view load from now on (MapLibre loads none for hidden layers).
    for (const slot of this.slots) slot.linesReady = false;
    // Layers a new style (a theme switch while hidden) dropped are added again.
    this.syncStatic(true);
    // Vehicles for this view before the layer draws again.
    const t = this.clock.now();
    this.computedZoom = this.map.getZoom();
    this.computeVehicles(t);
    this.attachVehicles();
    this.invalidate();
    this.publish();
    this.raf = requestAnimationFrame(this.frame);
  }

  /** Stop every live poll: each feed's and each rail network's. */
  private stopLive(): void {
    for (const slot of this.slots) slot.live.stop();
    for (const d of this.dispatchPolls.values()) d.poll.stop();
  }

  /** Sources the engine adds to the host's map (removed on dispose). */
  private sources(): string[] {
    return [SELECTED_PLACE_SOURCE, ...this.slots.flatMap((s) => s.ids.sources)];
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    this.setFollow(false);
    this.clearMapPadding();
    clearTimeout(this.urlTimer);
    for (const fn of this.cleanups) fn();
    this.stopLive();
    this.vehicles.detach();
    this.trace.detach();
    this.syncBasemap();
    removeSources(this.map, this.sources());
    this.listeners.clear();
  }

  // --- internals ---

  /** Data, the clock or the style changed: recompute vehicles and publish on the next frame. */
  private invalidate(): void {
    this.dirty = true;
    this.inputsChanged = true;
  }

  private publish(): void {
    this.snapshot = this.buildSnapshot(this.clock.now());
    this.lastPublish = performance.now();
    this.dirty = false;
    // Every control (selection, filters, follow) publishes, and vehicles may depend on it.
    this.inputsChanged = true;
    for (const fn of this.listeners) fn();
  }

  /**
   * What selection keys are resolved against in a feed: its shown plan and its places file (null
   * while it loads when `waitForPlaces` is false, so the key is a ref until the file is in).
   */
  private selectContext(
    slot: FeedSlot,
    waitForPlaces: boolean,
  ): SelectContext | undefined {
    const pp =
      slot.shown
      ?? slot.store.planFor(slot.displayDate(this.clock.now()), Infinity);
    if (!pp) return undefined;
    const places = slot.store.placesFor(pp);
    if (places === undefined && waitForPlaces) return undefined;
    return {
      feed: slot.feed,
      plan: pp.plan,
      hubs: hubsOf(pp.plan),
      places: places ?? null,
    };
  }

  /** The vehicle a `?select=` key names, if it names one of a feed here (select.ts → `vehicleKey`). */
  private vehicleOf(key: string): { feed: string; id: string } | undefined {
    for (const { config } of this.feeds) {
      const feed = config.feed.id;
      const id = vehicleOfKey(key, feed);
      if (id !== undefined) return { feed, id };
    }
    return undefined;
  }

  /**
   * Select what the URL's key names, once every feed's plan and places file are in: the first feed
   * that has it (a feature ID is one feed's), else it's elsewhere.
   */
  private resolveSelection(): void {
    const key = this.pendingSelect;
    if (key === undefined) {
      // The places file may have arrived: write the canonical key.
      if (this.place) this.writeUrl();
      return;
    }
    // Every feed in view is loaded (hidden, none are), with its plan and places file.
    if (
      !this.visible
      || this.feeds.some((f) => !f.slot && overlaps(f.coverage, this.near))
    )
      return;
    const contexts = this.slots.map((s) => this.selectContext(s, true));
    if (contexts.some((c) => !c)) return;
    for (const ctx of contexts) {
      const r = resolveSelect(key, ctx!);
      if (r === "elsewhere") continue;
      this.pendingSelect = undefined;
      if (!r) break;
      if ("vehicle" in r) this.selectVehicle(feedKey(ctx!.feed, r.vehicle));
      else this.showPlace(r.place);
      return;
    }
    if (this.pendingSelect === undefined) {
      // Not a key at all.
      this.writeUrl();
      return;
    }
    // No feed loaded has it: the host may move the map there, where a feed that has it loads, and
    // it's tried again (it stays pending).
    if (this.elsewhere !== key) {
      this.elsewhere = key;
      this.publish();
    }
  }

  /** The selection's key for the URL: canonical once it's resolved, else as given. */
  private selectionKey(): string | undefined {
    if (this.selected) return vehicleKey(this.selected.feed, this.selected.id);
    const slot = this.placeSlot();
    if (this.place && slot) {
      const ctx = this.selectContext(slot, false);
      return ctx && selectKey({ place: this.place }, ctx);
    }
    return this.pendingSelect ?? this.elsewhere;
  }

  private writeUrl(): void {
    if (!this.disposed) writeUrl(this.clock, this.selectionKey(), this.tz);
  }

  /** Writes the URL once a burst of clock changes settles (URL_WRITE_THROTTLE_MS). */
  private writeUrlSoon(): void {
    if (this.urlTimer !== undefined) return;
    this.urlTimer = setTimeout(() => {
      this.urlTimer = undefined;
      this.writeUrl();
    }, URL_WRITE_THROTTLE_MS);
  }

  /** The time bus frequencies are shown for: the clock's, at most FREQUENCY_INTERVAL_MS behind. */
  private frequencyTime(): number {
    return this.frequencyAt?.t ?? this.clock.now();
  }

  private sliderRange(t: number): [number, number] {
    const start = this.dayStart(this.displayDate(t));
    return [start + SLIDER_START_S * 1000, start + SLIDER_END_S * 1000];
  }

  private rtState: { mode: RtMode; label: string; title: string } = {
    mode: "unavailable",
    label: RT_BADGE.unavailable[0],
    title: RT_BADGE.unavailable[1],
  };
  private alerts: ServiceAlert[] = [];
  /** What `alerts` shows, to tell when it changes. */
  private alertsKey = "";
  private datasets: string[] = [];

  /**
   * First and last service dates the time bar's feed can show: with a timetable, and at most
   * DATE_AHEAD_DAYS from today.
   */
  private dateRange(): [ServiceDate, ServiceDate] | undefined {
    const feeds =
      this.feeds.find((f) => f.config.feed.id === this.clockFeed)?.manifest
        .feeds ?? [];
    if (!feeds.length) return undefined;
    const ahead = addDays(this.displayDate(Date.now()), DATE_AHEAD_DAYS);
    const end = feeds
      .map((x) => x.end)
      .sort()
      .at(-1)!;
    return [feeds.map((x) => x.start).sort()[0]!, end < ahead ? end : ahead];
  }

  private buildSnapshot(t: number): TransitSnapshot {
    const serviceDate = this.displayDate(t);
    const selected =
      this.selected === undefined ?
        undefined
      : (() => {
          const v = this.selectedVehicle();
          const pp =
            v && this.slotOf(v.feed)?.store.planFor(v.serviceDate, Infinity);
          const route =
            v ? this.slotOf(v.feed)?.shown?.routes.get(v.routeKey) : undefined;
          return {
            id: this.selectedId!,
            vehicle: v,
            route,
            stop:
              pp && v.stopId && pp.stopById.has(v.stopId) ?
                stopCard(pp, v.stopId, false)
              : undefined,
            trip: v && this.tripSummary(v),
            operator: pp?.plan.agency,
            datasets: this.datasetsOf([
              [route, v !== undefined && v.provenance !== "estimated"],
            ]),
          };
        })();
    const prev = this.snapshot as TransitSnapshot | undefined;
    const routes = this.slots.flatMap((s) => s.shown?.plan.routes ?? []);
    return {
      t,
      timezone: this.tz,
      zoneChangedAt: this.zoneChangedAt,
      mixedZones:
        new Set(this.feedsInView.map((f) => tzOffsetMs(t, this.zoneOf(f)))).size
        > 1,
      serviceDate,
      serviceLabel:
        this.slotOf(this.clockFeed)?.describeDate(serviceDate) ?? "…",
      playing: this.clock.playing,
      rate: this.clock.rate,
      live: this.clock.isLive(),
      sliderRange: this.sliderRange(t),
      dateRange: this.dateRange(),
      coverage: this.coverage,
      rt: this.rtState,
      alerts: this.alerts,
      // Stable identities, so React skips re-rendering the legend.
      routes: prev && sameRoutes(prev.routes, routes) ? prev.routes : routes,
      groups: this.groupsOf(),
      hiddenGroups: this.hiddenGroups,
      hidden: this.hidden,
      showBrandColors: this.showBrandColors,
      showStops: this.showStops,
      showStreets: this.showStreets,
      vehicles: this.vehicleChoice,
      routeLines: this.routeLines,
      corridors: this.slots.some((s) => Boolean(s.shown?.plan.corridorInfo)),
      // With the lines hidden there are none to wait for.
      linesReady: this.routeLines !== "on" || this.linesReady(),
      busFrequency: this.busFrequency,
      busFrequencyHour: (() => {
        const ft = this.frequencyTime();
        const day = this.dayStart(this.displayDate(ft));
        const from = day + nowWindowStart((ft - day) / 1000) * 1000;
        const same = prev?.busFrequencyHour;
        // A stable identity while the window stays put, so React skips re-rendering the key.
        return same?.[0] === from ? same : [from, from + 3600_000];
      })(),
      following: this.following,
      selected,
      place: this.placeSnapshot(t),
      back: this.trail.backLabel,
      pick: this.pick,
      datasets:
        prev && prev.datasets.join() === this.datasets.join() ?
          prev.datasets
        : this.datasets,
      elsewhere: this.elsewhere,
      inCoverage: this.feeds.some((f) => overlaps(f.coverage, this.view)),
    };
  }

  /** Every feed in view has its lines drawn: each is loaded, and its tiles in view are in. */
  private linesReady(): boolean {
    return this.feeds.every(
      (f) => !overlaps(f.coverage, this.view) || f.slot?.linesReady,
    );
  }

  /** The selected vehicle's trip: where and when riders can first board it (epoch ms), and its short id. */
  private tripSummary(v: VehicleState): SelectedVehicle["trip"] {
    const slot = this.slotOf(v.feed);
    // A vehicle's trip is loaded, or it wouldn't be drawn.
    const pp = slot?.store.planFor(v.serviceDate, Infinity);
    const pt = pp?.tripIndex.get(v.tripId);
    if (!slot || !pp || !pt) return undefined;
    const i = firstBoarding(pt.pattern);
    const from = pt.pattern.stops[i]!;
    return {
      start: slot.dayStart(v.serviceDate) + pt.dep[i]! * 1000,
      from: placeName(pp.plan, from),
      fromPlace: stopCard(pp, pp.plan.stops[from]!.id, true),
      shortId: shortId(pp.plan.tripIdPattern, v.tripId),
    };
  }

  /**
   * The selected place's card: departures from it after the shown time, from the timetable shifted
   * by the real-time corrections the vehicles use (packages/transit-core/DESIGN.md#departures).
   */
  private placeSnapshot(
    t: number,
  ): PlaceSnapshot | RouteSnapshot | SharedSnapshot | undefined {
    const slot = this.placeSlot();
    const pp = slot?.shown;
    if (!this.place || !slot || !pp) return undefined;
    return placeSnapshot(this.place, {
      pp,
      t,
      vehicles: this.lastVehicles,
      drawn: (v) => !this.hiddenRoute(v) && this.vehicleShown(v),
      corrections: (d) => slot.correctionsOn(d),
      datasetsOf: (routes) => this.datasetsOf(routes),
      segment: () => this.segmentInfo(),
      lineAlerts: (routeKey) => slot.lineAlertsAt(routeKey, t),
      stopAlerts: (stops) => slot.stopAlertsAt(stops, t),
      foreign: this.foreignBays(slot, this.place),
      foreignParent: this.foreignParent(slot, this.place),
    });
  }

  /**
   * A station's, exchange's or stop's ID in the registry (docs/DESIGN.md#feature-ids), from its
   * feed's places file: the same place in every feed.
   */
  private featureIdOf(slot: FeedSlot, place: Place): string | undefined {
    const places = slot.shown && placesOf(slot.shown.plan);
    if (!places) return undefined;
    if (place.kind === "station") return stationFeatureId(places, place.id);
    if (place.kind === "exchange")
      return places.places[place.id] ? place.id : undefined;
    if (place.kind === "stop")
      return stopFeatures(slot.shown!.plan)?.idOf.get(place.id);
    return undefined;
  }

  /**
   * Other loaded feeds' stops in a station or exchange: those their places files put in it (the
   * Fraser Valley's 66 at Lougheed Station), whose departures join its card
   * (packages/transit-map/README.md#feeds). For a stop, the same stop in other feeds
   * (docs/DESIGN.md#shared-stops) and its twins in its own (docs/DESIGN.md#twin-stops).
   */
  private foreignBays(slot: FeedSlot, place: Place): ForeignBays[] {
    const id = this.featureIdOf(slot, place);
    if (id === undefined) return [];
    return this.slots.flatMap((s) => {
      const pp = s.shown;
      const stops =
        !pp ? undefined
        : place.kind === "stop" ?
          stopFeatures(pp.plan)
            ?.stopsOf.get(id)
            ?.filter((x) => s !== slot || x !== place.id)
        : s === slot ? undefined
        : baysOf(pp.plan)?.get(id);
      return stops?.length ?
          [{ pp: pp!, stops, corrections: (d) => s.correctionsOn(d) }]
        : [];
    });
  }

  /** The station or exchange of another loaded feed's that the registry puts a stop in, if any. */
  private foreignParent(slot: FeedSlot, place: Place): PlaceSnapshot["partOf"] {
    const places = slot.shown && placesOf(slot.shown.plan);
    const id = place.kind === "stop" ? places?.parents[place.id] : undefined;
    if (id === undefined) return undefined;
    for (const s of this.slots) {
      const plan = s !== slot ? s.shown?.plan : undefined;
      const theirs = plan && placesOf(plan);
      if (!plan || !theirs) continue;
      const station = plan.stations.find(
        (x) => stationFeatureId(theirs, x.id) === id,
      );
      if (station)
        return {
          kind: "station",
          feed: s.feed,
          id: station.id,
          name: station.name,
        };
      const hub = hubsOf(plan).find((h) => h.id === id && !h.station);
      if (hub) return { kind: "exchange", feed: s.feed, id, name: hub.name };
    }
    return undefined;
  }

  /** Whether a vehicle's route is hidden. */
  private hiddenRoute(v: VehicleState): boolean {
    return this.slotOf(v.feed)?.hidden.has(v.routeKey) ?? false;
  }

  /**
   * When a feed's shown plan's places file arrives, its stations and exchanges replace the plan's
   * own grouping (src/hubs.ts): redraw them, and keep an open exchange card of that feed on the
   * exchange sharing its bays (its id is now the feature's).
   */
  private syncHubs(slot: FeedSlot): void {
    const pp = slot.shown;
    if (!pp) return;
    slot.store.placesFor(pp);
    const hubs = hubsOf(pp.plan);
    if (hubs === slot.shownHubs) return;
    const old = slot.shownHubs;
    slot.shownHubs = hubs;
    const place = this.place;
    if (
      place?.kind === "exchange"
      && place.feed === slot.feed
      && !hubs.some((h) => h.id === place.id)
    ) {
      const bays = new Set(old?.find((h) => h.id === place.id)?.bays);
      const now = hubs.find((h) => h.bays.some((b) => bays.has(b)));
      this.place =
        now ?
          now.station !== undefined ?
            { kind: "station", feed: slot.feed, id: now.station }
          : { kind: "exchange", feed: slot.feed, id: now.id }
        : undefined;
    }
    this.syncStatic(slot);
  }

  /**
   * Static layers follow each feed's plan for the displayed date (FeedSlot.drawStatic); whenever a
   * feed's are redrawn, what's map-wide goes with them: the brand colour switch, the selected
   * place's ring and the focus, and the vehicles' place beneath the labels. `force` redraws every
   * feed's (a new style) or one feed's even if its plan is unchanged.
   */
  private syncStatic(force: boolean | FeedSlot = false): void {
    const { map } = this;
    if (!this.visible || !this.styleReady || this.disposed) return;
    const t = this.clock.now();
    let drawn = false;
    for (const slot of this.slots) {
      const shown = slot.shown?.plan;
      const r = slot.drawStatic(map, t, {
        theme: this.theme,
        force: force === true || force === slot,
        hiddenGroups: this.hiddenGroups,
        showStops: this.stopsShown(),
        showLines: this.routeLines === "on",
        debug: this.debug,
        vehicles: this.vehicles,
        isDisposed: () => this.disposed,
      });
      if (slot.shown?.plan !== shown) this.mergeHidden();
      drawn ||= r === true;
    }
    this.syncSharedStops();
    if (!drawn) return;
    // A plan drawn for the first time: its stops count towards the primary feed.
    this.pickPrimary();
    // A new style (a theme switch) has no global state: set it again.
    applyBrandColors(map, this.showBrandColors);
    // The basemap as chosen: at start-up too, when the style was loaded before the engine.
    this.syncBasemap();
    this.syncPlaceHighlight();
    this.attachVehicles();
    // Published with the rest at the end (invalidate).
    this.invalidate();
  }

  /**
   * A stop several loaded feeds serve is drawn by one of them (`sharedStopOwners`), from every
   * copy's routes (docs/DESIGN.md#shared-stops): the others' copies are filtered out, the drawn one
   * shows while any copy's routes are shown (`SharedStops.kept`), lights up for any copy's focused
   * route (`focusStops`), and takes its frequency tier from them all (`writeStopStyles`). A card open
   * on another copy moves to the drawn stop, whose name and position it then shows.
   */
  private syncSharedStops(): void {
    const slots = this.slots.filter((s) => s.shown);
    const plans = slots.map((s) => s.shown!.plan);
    const same =
      this.sharedFor
      && plans.length === this.sharedFor.plans.length
      && plans.every((p, i) => p === this.sharedFor!.plans[i])
      && plans.every((p, i) => placesOf(p) === this.sharedFor!.places[i]);
    if (!same) {
      const owners = sharedStopOwners(
        slots.map((s) => ({ feed: s.feed, places: placesOf(s.shown!.plan) })),
      );
      this.sharedFor = {
        plans,
        places: plans.map((p) => placesOf(p)),
        owners,
        copies: sharedStopCopies(owners),
      };
    }
    const shared = this.sharedFor!;
    if (this.keptFor?.shared === shared && this.keptFor.hidden === this.hidden)
      return;
    this.keptFor = { shared, hidden: this.hidden };
    for (const slot of this.slots) {
      const kept = new Set<string>();
      for (const [stop, copies] of shared.copies.get(slot.feed) ?? [])
        if (copies.some((c) => this.servesShown(c.feed, c.stop)))
          kept.add(stop);
      slot.setSharedStops(
        { hidden: new Set(shared.owners.get(slot.feed)?.keys()), kept },
        this.styleReady ? this.map : undefined,
      );
    }
    if (same) return;
    const place = this.place && this.drawnStop(this.place);
    if (place && place !== this.place) {
      this.place = place;
      this.writeUrl();
      this.publish();
    }
    // A focused route's stops another feed draws (focusStops) may have changed.
    this.syncPlaceHighlight();
  }

  /** Whether a route that isn't hidden has a tick at a loaded feed's stop. */
  private servesShown(feed: string, stop: string): boolean {
    const slot = this.slotOf(feed);
    const plan = slot?.shown?.plan;
    return Boolean(
      plan
      && tickRoutes(plan)
        .get(stop)
        ?.some((r) => !slot.hidden.has(r)),
    );
  }

  /**
   * The stops (`feedKey`s) other feeds or twins draw for a feed's stops (`stops`, stop_ids): those
   * to light up with a focused route or combined route of that feed (`setFocus`).
   */
  private drawnElsewhere(feed: string, stops: Iterable<string>): string[] {
    const owners = this.sharedFor?.owners.get(feed);
    if (!owners?.size) return [];
    const out = new Set<string>();
    for (const s of stops) {
      const o = owners.get(s);
      if (o) out.add(feedKey(o.feed, o.stop));
    }
    return [...out];
  }

  /** A feed's stops (stop_ids) that other feeds or twins draw and a route has a tick at. */
  private routeStops(feed: string, route: string): string[] {
    const plan = this.slotOf(feed)?.shown?.plan;
    const owners = this.sharedFor?.owners.get(feed);
    if (!plan || !owners?.size) return [];
    const routes = tickRoutes(plan);
    return [...owners.keys()].filter((s) => routes.get(s)?.includes(route));
  }

  /**
   * Set every feed's stop ticks' frequency tiers (BusFrequencyLayer.writeStops): a stop drawn for
   * other copies too, the merge of every copy's (`mergeStopStyles`).
   */
  private writeStopStyles(): void {
    for (const slot of this.slots) {
      const layer = slot.frequencyLayer;
      if (!layer) continue;
      let merged: Map<string, StopStyle> | undefined;
      for (const [stop, copies] of this.sharedFor?.copies.get(slot.feed)
        ?? []) {
        const own = layer.stopStyle(stop);
        if (!own) continue;
        const others = copies.flatMap((c) => {
          const style = this.slotOf(c.feed)?.frequencyLayer?.stopStyle(c.stop);
          return style ? [{ style, sameFeed: c.feed === slot.feed }] : [];
        });
        (merged ??= new Map()).set(stop, mergeStopStyles(own, others));
      }
      layer.writeStops(this.map, merged);
    }
  }

  /** The stop the map draws for a stop place another loaded feed draws (else the place itself). */
  private drawnStop(place: Place): Place {
    if (place.kind !== "stop") return place;
    const owner = this.sharedFor?.owners.get(place.feed)?.get(place.id);
    return owner ? { kind: "stop", feed: owner.feed, id: owner.stop } : place;
  }

  /** Vehicles go beneath every feed's stop labels, above their focused routes (layers/order.ts). */
  private attachVehicles(): void {
    if (!this.visible || !this.styleReady) return;
    this.vehicles.attach(firstFeedLayer(this.map, VEHICLES_BEFORE_LAYER));
    // Trails beneath the vehicles.
    this.trace.dark = this.theme === "dark";
    if (this.routeLines === "trace") this.trace.attach(VEHICLES_LAYER);
    else this.trace.detach();
  }

  private frame = (): void => {
    if (this.disposed) return;
    const { clock, map } = this;
    const t = clock.now();
    for (const slot of this.slots) {
      slot.rt.update(t, this.sliderRange(t));
      slot.live.update(t);
    }
    for (const [network, d] of this.dispatchPolls)
      if (this.slots.some((s) => s.config.rail?.network === network))
        d.poll.update(t);
    // Feeds that left the view are unloaded in time, even while it stays put.
    if (performance.now() - this.lastFeedCheck > FEED_CHECK_MS)
      this.syncFeeds();
    // Vehicles (and the map repaint their upload triggers) only when something they depend on
    // changed: the time (once vehicles could have moved MAX_STEP_PX), the zoom (minimum drawn
    // sizes), or an input (data, selection, filters). Paused, that's almost never;
    // IDLE_RECOMPUTE_MS covers what ages with wall-clock time.
    const zoom = map.getZoom();
    const at = performance.now();
    // Culled: the view has moved past the area vehicles were worked out for.
    if (this.cullArea && !insideBounds(viewBounds(map), this.cullArea))
      this.inputsChanged = true;
    // Each feed's buses, and the rest of its vehicles, at their own rate: the time counts once the
    // fastest of them could have moved MAX_STEP_PX.
    const msPerM =
      (1000 * MAX_STEP_PX * metresPerPixel(map.getCenter().lat, zoom))
      / Math.abs(clock.rate || 1);
    if (this.inputsChanged || zoom !== this.computedZoom) {
      this.inputsChanged = false;
      this.computedZoom = zoom;
      this.computeVehicles(t);
    } else {
      const due = (feed: string, kind: VehicleKind) => {
        const g = this.computed.get(feed)?.[kind];
        return (
          !g
          || (t !== g.t && at - g.at >= msPerM / this.maxSpeedOf(feed, kind))
          || at - g.at > IDLE_RECOMPUTE_MS
        );
      };
      if (this.slots.some((s) => VEHICLE_KINDS.some((k) => due(s.feed, k))))
        this.computeVehicles(t, due);
    }
    if (performance.now() - this.lastCoverageUpdate > 1000) {
      this.lastCoverageUpdate = performance.now();
      const [lo, hi] = this.sliderRange(t);
      // The slider shades where the primary feed's buses are real (its badge's).
      const next = this.primary?.rt.coverageFor(lo, hi) ?? [];
      if (JSON.stringify(next) !== JSON.stringify(this.coverage)) {
        this.coverage = next;
        this.dirty = true;
      }
    }
    this.syncStatic();
    if (
      !this.frequencyAt
      || (t !== this.frequencyAt.t
        && at - this.frequencyAt.at >= FREQUENCY_INTERVAL_MS)
    ) {
      this.frequencyAt = { t, at };
      this.dirty = true; // "Now"'s label
    }
    const ft = this.frequencyTime();
    if (this.styleReady) {
      // Stop ticks are written once every feed's tiers are in: a shared stop's merges them.
      let stops = this.stopsMergedFor !== this.keptFor;
      for (const slot of this.slots) {
        if (!slot.frequencyLayer) continue;
        const date = slot.displayDate(ft);
        if (
          slot.frequencyLayer.update(
            map,
            date,
            (ft - slot.dayStart(date)) / 1000,
            this.busFrequency,
            slot.hidden,
            this.focusOf(slot),
          )
        )
          stops = true;
      }
      if (stops) {
        this.stopsMergedFor = this.keptFor;
        this.writeStopStyles();
      }
    }
    if (this.styleReady) this.syncRailFocus();
    for (const slot of this.slots)
      if (
        slot.syncRouteColors(this.styleReady ? map : undefined, this.vehicles, {
          t: ft,
          theme: this.theme,
          showBrandColors: this.showBrandColors,
          window: this.busFrequency,
        })
      )
        this.inputsChanged = true;
    if (this.following && this.styleReady) this.keepCentred();
    else if (this.clearPaddingPending && !map.isMoving())
      this.clearMapPadding();
    if (this.revealAt !== undefined && performance.now() > this.revealAt) {
      this.revealAt = undefined;
      const at = this.placePoint();
      const v = this.selectedVehicle();
      if (this.styleReady) {
        if (at) this.keepPointInView({ lon: at[0], lat: at[1] });
        else if (v) this.keepPointInView(v);
      }
    }
    if (this.revealSelected && this.styleReady && !map.isMoving()) {
      const v = this.selectedVehicle();
      if (v) {
        this.revealSelected = false;
        this.keepPointInView(v);
      }
    }

    const now = performance.now();
    if (
      this.dirty
      || (clock.playing && now - this.lastPublish > SNAPSHOT_INTERVAL_MS)
    )
      this.publish();
    // URL sync: periodically while playing away from live (discrete changes write immediately).
    if (now - this.lastUrlWrite > 2000 && clock.playing && !clock.isLive()) {
      this.lastUrlWrite = now;
      this.writeUrl();
    }
    this.raf = requestAnimationFrame(this.frame);
  };

  /**
   * The fastest a feed's vehicles of a kind are set to move (m/s, from its kinematics config), for
   * MAX_STEP_PX: its buses' mode, or every other mode and every route's own setting.
   */
  private maxSpeedOf(feed: string, kind: VehicleKind): number {
    const key = `${feed}|${kind}`;
    let v = this.maxSpeeds.get(key);
    if (v === undefined) {
      const k = this.feeds.find((f) => f.config.feed.id === feed)!.config
        .kinematics;
      v =
        Math.max(
          1,
          ...(kind === "bus" ?
            [k.modes.bus?.maxSpeed ?? 0]
          : [
              ...Object.entries(k.modes)
                .filter(([mode]) => mode !== "bus")
                .map(([, m]) => m.maxSpeed),
              ...Object.values(k.routes).map((r) => r.maxSpeed ?? 0),
            ]),
        ) / 3.6;
      this.maxSpeeds.set(key, v);
    }
    return v;
  }

  /**
   * Every feed's vehicles at t, the corrections and badges that go with them, drawn on the map.
   * With `due`, only the groups (a feed's buses, or the rest of its vehicles) it accepts are worked
   * out again; the others are drawn as last computed.
   */
  private computeVehicles(
    t: number,
    due?: (feed: string, kind: VehicleKind) => boolean,
  ): void {
    // Hidden routes aren't computed, except the selected vehicle's and the open route card's:
    // hiding a layer hides it from the map, but its cards stay true. Until the selected vehicle
    // has been seen, compute everything to find it.
    const keep = new Set<string>();
    if (this.selectedRoute) keep.add(this.selectedRoute);
    const place = this.place;
    if (place?.kind === "route") keep.add(feedKey(place.feed, place.id));
    for (const r of this.segmentInfo()?.routes ?? [])
      keep.add(feedKey(place!.feed, r));
    // A station's or stop's card links its departures to their vehicles, wherever they are.
    const card = this.snapshot.place;
    if (card && "groups" in card)
      for (const r of [...card.routes, ...card.groups.map((g) => g.route)])
        keep.add(routeId(r));
    // Culled to the view and its margin, but for those routes; everywhere until the selected
    // vehicle has been found. Only recomputing every group moves the area, so every group's
    // vehicles are for the same one.
    const area =
      this.selected && !this.selectedRoute ? undefined
      : due && this.cullArea ? this.cullArea
      : grow(viewBounds(this.map), CULL_MARGIN);
    this.cullArea = area;
    const keptRoutes = [...keep].sort().join();
    if (keptRoutes !== this.keptRoutes) {
      this.keptRoutes = keptRoutes;
      this.dirty = true;
    }
    const at = performance.now();
    const byFeed = this.slots.map((slot) => {
      const visible =
        !slot.hidden.size || (this.selected && !this.selectedRoute) ?
          undefined
        : new Set(
            (slot.shown?.plan.routes ?? [])
              .map((r) => r.key)
              .filter(
                (k) => !slot.hidden.has(k) || keep.has(feedKey(slot.feed, k)),
              ),
          );
      const selected = this.selected;
      const own = selected?.feed === slot.feed ? selected.id : undefined;
      let groups = this.computed.get(slot.feed);
      if (!groups) this.computed.set(slot.feed, (groups = {}));
      for (const kind of VEHICLE_KINDS) {
        const was = groups[kind];
        if (was && due && !due(slot.feed, kind)) continue;
        const out = slot.vehiclesAt(t, {
          kind,
          visible,
          selected: (id) => id === own,
          place: place !== undefined,
          within: area && {
            bounds: area,
            except: new Set(
              [...keep].flatMap((k) => {
                const r = splitFeedKey(k);
                return r?.feed === slot.feed ? [r.key] : [];
              }),
            ),
          },
        });
        groups[kind] = { out, t, at };
      }
      slot.syncFerryPair(this.styleReady ? this.map : undefined, t);
      const bus = groups.bus!.out;
      const other = groups.other!.out;
      return {
        vehicles: [...other.vehicles, ...bus.vehicles],
        mode: bus.mode,
        live: bus.live,
        aisUsed: other.aisUsed,
      };
    });
    this.lastVehicles = byFeed.flatMap((f) => f.vehicles);
    if (this.selected) {
      const v = this.selectedVehicle();
      if (v) this.selectedRoute = feedKey(v.feed, v.routeKey);
    }

    const alerts = this.slots.flatMap((s) => s.serviceAlertsAt(t, this.view));
    const alertsKey = alerts
      .map((a) =>
        [a.id, a.start, a.end, a.routes.map(routeId).join()].join("|"),
      )
      .join("\n");
    if (alertsKey !== this.alertsKey) {
      this.alerts = alerts;
      this.alertsKey = alertsKey;
      this.dirty = true;
    }
    // The badge says where the primary feed's buses come from.
    const primary = this.primary;
    const mode =
      byFeed[primary ? this.slots.indexOf(primary) : -1]?.mode ?? "unavailable";
    const [label, title] = RT_BADGE[mode];
    const status = primary?.rt.liveStatus();
    const fullTitle = status ? `${title} (${status})` : title;
    if (
      mode !== this.rtState.mode
      || label !== this.rtState.label
      || fullTitle !== this.rtState.title
    ) {
      this.rtState = { mode, label, title: fullTitle };
      this.dirty = true;
    }
    this.datasets = this.datasetsDrawn(
      byFeed.flatMap((f) => f.live),
      new Set(
        this.slots.filter((_, i) => byFeed[i]!.aisUsed).map((s) => s.feed),
      ),
    );

    if (!this.styleReady) return;
    // Vehicles on routes drawn, and live ones only if so chosen: those in view leave trails, even
    // while Vehicles is "none".
    const listed = this.lastVehicles.filter(
      (v) =>
        !this.hiddenRoute(v)
        && !(this.vehicleChoice === "live" && v.provenance === "estimated"),
    );
    this.vehicles.update(
      // The selected vehicle stays, so its card (and follow) still point at something; those
      // worked out off the area for a card aren't drawn.
      this.lastVehicles.filter(
        (v) =>
          this.isSelected(v)
          || (this.vehicleShown(v)
            && !this.hiddenRoute(v)
            && (!area || contains(area, v.lon, v.lat))),
      ),
      this.theme === "dark",
    );
    if (this.routeLines === "trace") {
      const view = viewBounds(this.map);
      this.trace.record(listed, t, (v) => contains(view, v.lon, v.lat));
    }
  }

  /**
   * The datasets behind routes: each route's schedule (the plan's, else its feed's), and its
   * provider's real-time data where `realtime` (real positions or predicted times are shown).
   */
  private datasetsOf(
    routes: Iterable<[PlanRoute | undefined, boolean]>,
  ): string[] {
    const out = new Set<string>();
    for (const [route, realtime] of routes) {
      const schedule =
        route?.dataset
        ?? (route && this.slotOf(route.feed)?.config.feed.dataset);
      if (!route || !schedule) continue;
      out.add(schedule);
      const rt = realtime ? realtimeOf(schedule) : undefined;
      if (rt) out.add(rt);
    }
    return [...out];
  }

  /** What the map shows right now, for the attribution control (docs/DESIGN.md#attribution). */
  private datasetsDrawn(
    rtVehicles: readonly VehicleState[],
    aisFeeds: ReadonlySet<string>,
  ): string[] {
    const routeOf = (v: VehicleState) =>
      this.slotOf(v.feed)?.shown?.routes.get(v.routeKey);
    // What's in view: feeds loaded for the margin around it aren't credited.
    const view = this.view;
    const seen = (v: VehicleState) => !view || contains(view, v.lon, v.lat);
    const shown = this.slots.filter((s) =>
      overlaps(this.feeds.find((f) => f.slot === s)?.coverage ?? null, view),
    );
    const vehicles = this.lastVehicles.filter(seen);
    const out = this.datasetsOf([
      ...shown.flatMap((s) =>
        (s.shown?.plan.routes ?? [])
          .filter((r) => !s.hidden.has(r.key))
          .map((r): [PlanRoute, boolean] => [r, false]),
      ),
      ...vehicles.map((v): [PlanRoute | undefined, boolean] => [
        routeOf(v),
        false,
      ]),
      ...rtVehicles
        .filter(seen)
        .map((v): [PlanRoute | undefined, boolean] => [routeOf(v), true]),
    ]);
    // AIS fixes moved a vessel in view.
    if (vehicles.some((v) => v.mode === "ferry" && aisFeeds.has(v.feed)))
      out.push("aisstream");
    // The track network is imported from OpenStreetMap plus our overrides; corrections are ours.
    if (shown.some((s) => s.tracks)) out.push("osm", "transitopia");
    return out;
  }

  /** Debug handle for the console (window.transit). */
  debugHandle(): object {
    return {
      map: this.map,
      clock: this.clock,
      slots: () => this.slots,
      store: () => this.primary?.store,
      rt: () => this.primary?.rt,
      vehicles: () => this.lastVehicles,
    };
  }
}

const VEHICLE_KINDS: readonly VehicleKind[] = ["bus", "other"];

/** Live dispatch's versions by service date (the live dispatch section). */
type LiveDispatchVersions = Record<string, VersionPointer>;

/** Whether two bounds overlap (never with null or undefined). */
function overlaps(a: Bounds | null, b: Bounds | undefined): boolean {
  return (
    !!a && !!b && a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3]
  );
}

/** The map's view as bounds (rotated or pitched: what encloses it). */
function viewBounds(map: MlMap): Bounds {
  const b = map.getBounds();
  return [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()];
}

/** Bounds grown by a fraction of their size on every side. */
function grow(b: Bounds, f: number): Bounds {
  const dx = (b[2] - b[0]) * f;
  const dy = (b[3] - b[1]) * f;
  return [b[0] - dx, b[1] - dy, b[2] + dx, b[3] + dy];
}

/** Whether `a` lies within `b`. */
function insideBounds(a: Bounds, b: Bounds): boolean {
  return a[0] >= b[0] && a[1] >= b[1] && a[2] <= b[2] && a[3] <= b[3];
}

function contains(b: Bounds, lon: number, lat: number): boolean {
  return lon >= b[0] && lon <= b[2] && lat >= b[1] && lat <= b[3];
}

function sameRoutes(a: PlanRoute[], b: PlanRoute[]): boolean {
  return (
    a.length === b.length
    && a.every(
      (r, i) =>
        r.feed === b[i]!.feed
        && r.key === b[i]!.key
        && r.color === b[i]!.color
        && r.label === b[i]!.label,
    )
  );
}

/** A saved choice, if it's still one of `choices`, else the last (the default). */
function oneOf<T extends string>(choices: readonly T[], saved: string): T {
  return choices.includes(saved as T) ? (saved as T) : choices.at(-1)!;
}
