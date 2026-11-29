import React from "react";
import type {
  Departure,
  Frequency as FrequencyFigures,
  PlaceGroup,
  PlaceSnapshot,
  TransitEngine,
  TransitSnapshot,
} from "@transitopia/transit-map/engine.ts";
import type { Place } from "@transitopia/transit-map/url.ts";
import { routeId } from "@transitopia/transit-map/keys.ts";
import {
  routeShortName,
  type PlanRoute,
} from "@transitopia/transit-core/plan/types.ts";
import { bayLabel } from "@transitopia/transit-core/plan/exchanges.ts";
import { creditsFor, legendsFor } from "@transitopia/shared/datasets.ts";
import { transitApi } from "../config.ts";

import {
  CardSection,
  InfoCard,
  TimeMark,
  shareLink,
  type CardAction,
  type Mark,
} from "../components/InfoCard.tsx";
import { Menu, type MenuItem } from "../components/Menu.tsx";
import type { IconId } from "../components/Icon.tsx";
import {
  cardClock,
  cardMinutes,
  timeState,
  toHeadsign,
  type CardClock,
} from "./format.ts";
import {
  badge,
  RouteBadge,
  RouteBadgeStack,
  routeColorsFor,
  type RouteColors,
} from "./RouteBadge.tsx";
import { bandOf, waitText } from "./frequency.ts";
import { PlaceChip } from "./PlaceChip.tsx";
import { AlertsSection } from "./Alerts.tsx";

/** "Eastbound E Hastings St @ Main St" → ["Eastbound", "E Hastings St @ Main St"]. */
function splitDirection(name: string): [string | undefined, string] {
  const m = /^(North|South|East|West)bound\s+(.*)$/i.exec(name);
  return m ? [`${m[1]}bound`, m[2]!] : [undefined, name];
}

const stationName = (name: string) => name.replace(/\s+Station$/i, "");

/** Live green only while live; otherwise recorded (from real-time data) or estimated (timetable). */
function markOf(d: Departure, live: boolean): Mark {
  if (d.source === "schedule") return "estimated";
  return live ? "live" : "recorded";
}

/** Live: "Now", "3 min" (first) or "9m" (later); otherwise clock times, no countdowns. */
function timeText(
  d: Departure,
  now: number,
  live: boolean,
  first: boolean,
  clock: CardClock,
) {
  if (!live) return cardMinutes(d.t, clock);
  const m = Math.max(0, Math.round((d.t - now) / 60_000));
  if (m === 0) return "Now";
  return first ? `${m} min` : `${m}m`;
}

/** "Any Canada Line to Bridgeport" (one route), or "R5 or 14, to Renfrew St". */
function sharedLabel(routes: PlanRoute[], to: string): string {
  return routes.length === 1 ?
      `Any ${routes[0]!.label} to ${to}`
    : `${routes.map(badge).join(" or ")}, to ${to}`;
}

/** "Platform 2", "Platforms 1, 2" (or "Bay 5" for buses), or "" where unknown. */
function platformsText(platforms: readonly string[], bus: boolean): string {
  const noun = bus ? "Bay" : "Platform";
  return platforms.length ?
      `${noun}${platforms.length > 1 ? "s" : ""} ${platforms.join(", ")}`
    : "";
}

/** "Wait up to 15m · OK": the worst wait in the next hour, and its band. */
const Frequency: React.FC<{
  frequency: FrequencyFigures;
  /** Bold, in the text colour, within a sentence (a bracket's footnote), rather than muted. */
  strong?: boolean;
}> = ({ frequency: f, strong }) => {
  const band = bandOf(f.wait);
  return (
    <span
      className={`inline-flex flex-wrap items-center gap-x-1.5 text-[12.5px] ${strong ? "font-bold" : "mt-0.5 font-semibold text-(--card-muted)"}`}>
      {waitText(f.wait, strong)} ·
      <span className="inline-flex items-center gap-1">
        <span
          aria-hidden="true"
          className="h-2.5 w-2.5 flex-none rounded-[3px]"
          style={{ background: band.color }}
        />
        <strong className="text-(--card-text)">{band.name}</strong>
      </span>
    </span>
  );
};

/** A departure row's look; as a menu trigger it fills the section's width and highlights while open. */
const rowClass = (open: boolean) =>
  `-mx-2 flex min-h-10 w-[calc(100%+1rem)] items-center gap-2.5 rounded-lg px-2 py-2 text-left hover:bg-(--card-hover) ${open ? "bg-(--card-combined-bg)" : ""}`;

/**
 * A departure row opens a menu of what it names (apps/web/README.md#cross-references): its route,
 * its bus bay, and the vehicle on its next trip when that's on the map. Always a menu, even with only
 * the route in it, so a row behaves the same whether or not its vehicle is out yet.
 */
const GroupRow: React.FC<{
  group: PlaceGroup;
  now: number;
  live: boolean;
  /** The zone clock times are shown in (the place's). */
  clock: CardClock;
  items: MenuItem[];
  colors: (r: PlanRoute) => RouteColors;
}> = ({ group, now, live, clock, items, colors }) => {
  const [first, ...rest] = group.departures;
  const cancelled = group.departures.filter((d) => d.cancelled);
  const note = [
    platformsText(group.platforms, group.route.mode === "bus"),
    cancelled.length ?
      `${cancelled.map((d) => cardMinutes(d.sched, clock)).join(", ")} cancelled`
    : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const time = (d: Departure, isFirst: boolean) => (
    <span
      key={d.tripId}
      className={`flex items-center gap-[3px] ${d.cancelled ? "text-(--card-faint) line-through" : ""}`}>
      {d.cancelled ? null : (
        <TimeMark mark={markOf(d, live)} size={isFirst ? "md" : "sm"} />
      )}
      {timeText(d, now, live, isFirst, clock)}
    </span>
  );
  const content = (
    <>
      <RouteBadge route={group.route} colors={colors(group.route)} />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="text-[14.5px] leading-snug">
          {toHeadsign(group.headsign)}
        </span>
        {note ?
          <span className="text-[12.5px] leading-snug text-(--card-muted)">
            {note}
          </span>
        : null}
        {group.frequency ?
          <Frequency frequency={group.frequency} />
        : null}
      </span>
      {first ?
        <span className="flex flex-col items-end gap-px whitespace-nowrap tabular-nums">
          <span className="text-[15px] font-extrabold">
            {time(first, true)}
          </span>
          {rest.length ?
            <span className="flex items-center gap-2 text-[12.5px] font-semibold text-(--card-muted)">
              {rest.map((d) => time(d, false))}
            </span>
          : null}
        </span>
      : null}
    </>
  );
  return (
    <Menu
      label={`${group.route.label} ${toHeadsign(group.headsign).toLowerCase()}`}
      iconTrigger={false}
      trigger={content}
      items={items}
      triggerClassName={rowClass}
    />
  );
};

/**
 * A station, bus exchange or bus stop (apps/web/README.md#station-and-stop-cards): what leaves after
 * the map's time, one row per route and destination ordered by platform or bay, then route number, then the soonest,
 * with how often each runs in the next hour, and routes that share a stretch from here bracketed or combined. A station lists its
 * trains, then its sailings, then the buses from its bays.
 */
export const PlaceCard: React.FC<{
  engine: TransitEngine;
  snap: TransitSnapshot;
}> = ({ engine, snap }) => {
  const place = snap.place;
  if (!place || place.kind === "route" || place.kind === "shared") return null;
  return <PlaceCardBody engine={engine} snap={snap} place={place} />;
};

type Shared = PlaceSnapshot["shared"][number];

/** A station card's sections: trains (SkyTrain and West Coast Express), sailings, buses. */
type DepartureKind = "train" | "ferry" | "bus";
const kindOf = (r: PlanRoute): DepartureKind =>
  r.mode === "bus" || r.mode === "ferry" ? r.mode : "train";
const VEHICLE: Record<DepartureKind, { noun: string; icon: IconId }> = {
  train: { noun: "train", icon: "train" },
  ferry: { noun: "ferry", icon: "ferry" },
  bus: { noun: "bus", icon: "bus-front-fill" },
};
const NOUNS: Record<DepartureKind, string> = {
  train: "trains",
  ferry: "sailings",
  bus: "buses",
};

/**
 * What a shared stretch's row (or a bracket's footnote) opens (apps/web/README.md#cross-references):
 * its combined route, where it has one. Without, it's plain text.
 */
const SharedMenu: React.FC<{
  shared: Shared;
  items: MenuItem[];
  triggerClassName: (open: boolean) => string;
  plain: string;
  children: React.ReactNode;
}> = ({ shared: s, items, triggerClassName, plain, children }) =>
  items.length ?
    <Menu
      label={sharedLabel(s.routes, s.to)}
      iconTrigger={false}
      trigger={children}
      items={items}
      triggerClassName={triggerClassName}
    />
  : <div className={plain}>{children}</div>;

const SharedRow: React.FC<{
  shared: Shared;
  colors: (r: PlanRoute) => RouteColors;
  items: MenuItem[];
}> = ({ shared: s, colors, items }) => (
  <SharedMenu
    shared={s}
    items={items}
    plain="my-1 flex items-center gap-2.5 rounded-[10px] border-0! bg-(--card-combined-bg) px-3 py-2.5"
    triggerClassName={(open) =>
      `my-1 flex w-full items-center gap-2.5 rounded-[10px] bg-(--card-combined-bg) px-3 py-2.5 text-left hover:ring-1 hover:ring-(--card-border) ${open ? "ring-1 ring-(--card-border)" : ""}`
    }>
    <RouteBadgeStack routes={s.routes} colors={colors} />
    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
      <span className="text-sm leading-snug font-bold">
        {sharedLabel(s.routes, s.to)}
      </span>
      {s.platforms.length ?
        <span className="text-[12.5px] leading-snug text-(--card-muted)">
          {platformsText(s.platforms, s.routes[0]?.mode === "bus")}
        </span>
      : null}
      {s.frequency ?
        <Frequency frequency={s.frequency} />
      : null}
    </div>
  </SharedMenu>
);

/** Trains and sailings first, as the plan lists them; then buses by route number (19, 240, N24, R5). */
const byRouteNumber = (a: PlanRoute, b: PlanRoute) =>
  Number(a.mode === "bus") - Number(b.mode === "bus")
  || (a.mode === "bus" ?
    routeShortName(a).localeCompare(routeShortName(b), undefined, {
      numeric: true,
    })
  : 0);

/** As a shared stretch's `groups` name it: `${routeId}|${headsign}`. */
const groupKey = (g: PlaceGroup) => `${routeId(g.route)}|${g.headsign}`;
const sharedKey = (s: Shared) => s.routes.map((r) => r.key).join() + s.to;

/**
 * The rows of a shared stretch whose trips all leave from one platform, bay or street stop, tied by
 * a rail on the left, with what they add up to under them ("Either one, to Columbia · every ~6m · Good").
 */
const SharedBracket: React.FC<{
  shared: Shared;
  children: React.ReactNode;
  count: number;
  items: MenuItem[];
}> = ({ shared: s, children, count, items }) => (
  <div className="flex gap-2">
    <span
      aria-hidden="true"
      className="mt-2.5 mb-2 w-[3px] flex-none rounded-sm bg-(--card-bracket)"
    />
    <div className="min-w-0 flex-1">
      <div className="divide-y divide-(--card-divider)">{children}</div>
      <SharedMenu
        shared={s}
        items={items}
        plain="mb-2 flex flex-wrap items-center gap-x-1.5 text-[12.5px] leading-snug font-bold"
        triggerClassName={(open) =>
          `-mx-1 mb-1 flex w-[calc(100%+0.5rem)] flex-wrap items-center gap-x-1.5 rounded-md px-1 py-1 text-left text-[12.5px] leading-snug font-bold hover:bg-(--card-hover) ${open ? "bg-(--card-combined-bg)" : ""}`
        }>
        {count === 2 ? "Either one" : "Any of these"}, to {s.to}
        {s.frequency ?
          <>
            {" ·"}
            <Frequency frequency={s.frequency} strong />
          </>
        : null}
      </SharedMenu>
    </div>
  </div>
);

/**
 * One kind of departure (trains, sailings or buses), a row per group in platform and route order. A
 * shared stretch brackets its rows where it can: all of them in this list, next to each other, from
 * one platform or bay (or a street stop), and none in another stretch's bracket. Any other is a
 * combined row on top. A nested stretch (`within` a wider one) is only ever a bracket inside the
 * wider one's (the 240 and 241 to Chesterfield Ave inside "Any of these, to Denman St"), its rows
 * moved up to the first of them; it isn't shown where the wider one isn't bracketed.
 */
const DepartureList: React.FC<{
  title: string;
  groups: PlaceGroup[];
  shared: Shared[];
  /** The wider stretch a stretch carries on from, if any (`within`). */
  parentOf: (s: Shared) => Shared | undefined;
  empty: string;
  snap: TransitSnapshot;
  clock: CardClock;
  itemsFor: (g: PlaceGroup) => MenuItem[];
  sharedItems: (s: Shared) => MenuItem[];
  colors: (r: PlanRoute) => RouteColors;
}> = ({
  title,
  groups,
  shared,
  parentOf,
  empty,
  snap,
  clock,
  itemsFor,
  sharedItems,
  colors,
}) => {
  const index = new Map(groups.map((g, i) => [groupKey(g), i]));
  const shown = new Set(index.keys());
  const inList = (s: Shared) =>
    s.groups.length > 1 && s.groups.every((k) => shown.has(k));
  // Of `of`, those no other one shares a row with.
  const apart = (of: Shared[]) =>
    of.filter(
      (s) =>
        !of.some((o) => o !== s && o.groups.some((k) => s.groups.includes(k))),
    );
  const top = shared.filter((s) => !parentOf(s));
  const outers = apart(
    top.filter((s) => {
      if (s.platforms.length > 1 || !inList(s)) return false;
      const at = s.groups.map((k) => index.get(k)!).toSorted((a, b) => a - b);
      return at.every((i, n) => i === at[0]! + n);
    }),
  );
  const bracketed = new Set([
    ...outers,
    ...outers.flatMap((outer) =>
      apart(shared.filter((s) => parentOf(s) === outer && inList(s))),
    ),
  ]);
  const row = (g: PlaceGroup) => (
    <GroupRow
      key={groupKey(g)}
      group={g}
      now={snap.t}
      live={snap.live}
      clock={clock}
      items={itemsFor(g)}
      colors={colors}
    />
  );
  // `rows` in order, each bracket directly inside `outer` (or at the top) where its first row is, holding all of its own.
  const blocks = (
    rows: PlaceGroup[],
    outer: Shared | undefined,
  ): React.ReactNode[] => {
    const owner = new Map<string, Shared>();
    for (const s of bracketed)
      if (parentOf(s) === outer) for (const k of s.groups) owner.set(k, s);
    const order = new Map<PlaceGroup | Shared, PlaceGroup[]>();
    for (const g of rows) {
      const at = owner.get(groupKey(g)) ?? g;
      order.set(at, [...(order.get(at) ?? []), g]);
    }
    return [...order].map(([at, members]) =>
      "route" in at ?
        row(at)
      : <SharedBracket
          key={sharedKey(at)}
          shared={at}
          count={members.length}
          items={sharedItems(at)}>
          {blocks(members, at)}
        </SharedBracket>,
    );
  };
  const rows = blocks(groups, undefined);
  const onTop = top.filter(
    (s) => !bracketed.has(s) && s.groups.some((k) => shown.has(k)),
  );
  return (
    <CardSection title={title}>
      {onTop.map((s) => (
        <SharedRow
          key={sharedKey(s)}
          shared={s}
          colors={colors}
          items={sharedItems(s)}
        />
      ))}
      {groups.length ?
        rows
      : <p className="py-2 text-sm text-(--card-muted)">{empty}</p>}
    </CardSection>
  );
};

/**
 * A stop's numbers on its sign: "Stop #50913", or for a stop several operators serve, each with
 * its operator ("Stop #120092 (BC Transit), #60979 (TransLink)", docs/DESIGN.md#shared-stops).
 */
export function stopNumbers(codes: PlaceSnapshot["codes"]): string | undefined {
  if (!codes.length) return undefined;
  const named = new Set(codes.map((c) => c.agency)).size > 1;
  return `Stop ${codes
    .map((c) => `#${c.code}${named && c.agency ? ` (${c.agency})` : ""}`)
    .join(", ")}`;
}

/**
 * A stop's OpenStreetMap node, from its osm-node ref in the registry (docs/DESIGN.md#osm-bus-stops),
 * asked of the feature resolver when its card opens: undefined until it answers, and without one.
 */
function useOsmNode(feature: string | undefined): string | undefined {
  const [found, setFound] = React.useState<{
    feature: string;
    node?: string;
  }>();
  React.useEffect(() => {
    if (!feature || !transitApi) return;
    let cancelled = false;
    fetch(`${transitApi}features/${encodeURIComponent(feature)}`)
      .then((r) =>
        r.ok ? (r.json() as Promise<{ refs?: string[] }>) : undefined,
      )
      .then((f) => {
        const ref = f?.refs?.find((r) => r.startsWith(OSM_NODE));
        if (!cancelled)
          setFound(
            ref ? { feature, node: ref.slice(OSM_NODE.length) } : { feature },
          );
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [feature]);
  return found && found.feature === feature ? found.node : undefined;
}
const OSM_NODE = "osm-node:";

const PlaceCardBody: React.FC<{
  engine: TransitEngine;
  snap: TransitSnapshot;
  place: PlaceSnapshot;
}> = ({ engine, snap, place }) => {
  const osmNode = useOsmNode(place.feature);
  const state = timeState(snap);
  const clock = cardClock(snap.t, place.timezone, snap.timezone);
  const colors = routeColorsFor(engine);
  const station = place.kind === "station";
  const exchange = place.kind === "exchange";
  const isBus = (r: PlanRoute) => r.mode === "bus";
  const railRoutes = place.routes.filter((r) => !isBus(r));
  const rail = railRoutes.length > 0;
  const [direction, stopName] = splitDirection(place.name);
  // A bay by its number ("Bay 7"); one whose name has none ("Westbank Exch") by its name, since its
  // stop number is under the title.
  const bayName =
    place.partOf ?
      bayLabel({ name: place.name, platform: place.platform })
    : undefined;
  const bay = bayName === "Bay" ? undefined : bayName;
  const title =
    station ? stationName(place.name)
    : exchange ? place.name
    : bay !== undefined ? bay
    : stopName;
  const mainRoute = railRoutes[0];
  const realtime = place.groups.some((g) =>
    g.departures.some((d) => d.source !== "schedule"),
  );
  // A station lists its trains, then its sailings, then the buses from its bays.
  const sections = (["train", "ferry", "bus"] as const)
    .map((kind) => ({
      kind,
      groups: place.groups.filter((g) => kindOf(g.route) === kind),
      shared: place.shared.filter((s) => kindOf(s.routes[0]!) === kind),
    }))
    .filter(
      (x) =>
        x.groups.length
        || place.routes.some((r) => kindOf(r) === x.kind)
        || (x.kind === "bus" && place.bays.length),
    );
  const has = (kind: DepartureKind) => sections.some((x) => x.kind === kind);
  // Cards opened from this one get a back strip returning here.
  const go = (p: Place) => () => engine.open({ place: p }, title);
  const itemsFor = (g: PlaceGroup): MenuItem[] => {
    const items: MenuItem[] = [
      {
        id: "route",
        label: `View route: ${g.route.label}`,
        lead: <RouteBadge route={g.route} colors={colors(g.route)} />,
        onSelect: go({ kind: "route", feed: g.route.feed, id: g.route.key }),
      },
    ];
    const bay =
      g.stopIds.length === 1 ?
        place.bays.find((b) => b.id === g.stopIds[0] && b.feed === g.route.feed)
      : undefined;
    if (bay)
      items.push({
        id: "stop",
        label: `View stop: ${bay.label}`,
        icon: "bus-stop",
        onSelect: go({ kind: "stop", feed: bay.feed, id: bay.id }),
      });
    // Where it ends, so a rider new to the route sees which way it goes (and a short turn's end).
    if (g.terminus)
      items.push({
        id: "terminus",
        label: `View destination: ${g.terminus.name}`,
        icon: g.terminus.place.kind === "station" ? "station" : "bus-stop",
        onSelect: go(g.terminus.place),
      });
    const next = g.departures.find((d) => !d.cancelled);
    const vehicle = g.vehicle;
    if (vehicle && next) {
      const kind = kindOf(g.route);
      items.push({
        id: "vehicle",
        label: `View ${VEHICLE[kind].noun}`,
        icon: VEHICLE[kind].icon,
        note: `${toHeadsign(g.headsign)} · ${timeText(next, snap.t, snap.live, true, clock)}`,
        onSelect: () => engine.open({ vehicle }, title),
      });
    }
    return items;
  };
  // A shared stretch's combined route (packages/transit-core/DESIGN.md#combined-routes).
  const sharedItems = (s: Shared): MenuItem[] =>
    s.segment ?
      [
        {
          id: "combined",
          label: "Show combined route",
          icon: "segment",
          onSelect: go(s.segment),
        },
      ]
    : [];
  const actions: CardAction[] = [
    {
      id: "centre",
      label: "Centre on map",
      icon: "crosshair",
      onSelect: () => engine.locateSelected(),
    },
    ...place.bays.map((b): CardAction => ({
      id: `bay-${b.id}`,
      label: `Only ${b.label}`,
      icon: "bus-stop",
      onSelect: go({ kind: "stop", feed: b.feed, id: b.id }),
    })),
    {
      id: "share",
      label: "Share link",
      icon: "share",
      onSelect: () => shareLink(location.href, `${title} · Transitopia`),
    },
  ];
  const eyebrow =
    exchange ? "Bus exchange"
    : !station ?
      place.partOf ?
        `Bus bay · ${stationName(place.partOf.name)}`
      : `Bus stop${direction ? ` · ${direction}` : ""}`
    : railRoutes.every((r) => r.mode === "skytrain") ? "SkyTrain station"
    : railRoutes.every((r) => r.mode === "light-rail") ? "Light rail station"
    : railRoutes.every((r) => r.mode === "ferry") ? "Ferry terminal"
    : "Station";
  const when = (noun: string) =>
    snap.live ?
      `Next ${noun}`
    : `${noun[0]!.toUpperCase()}${noun.slice(1)} after ${cardMinutes(snap.t, clock)}`;
  return (
    <InfoCard
      tile={
        station ?
          {
            icon: "station",
            bg: mainRoute?.color ?? "#4b5563",
            fg: mainRoute?.textColor ?? "#fff",
          }
        : { icon: "bus-stop", bg: "#4b5563", fg: "#fff" }
      }
      eyebrow={eyebrow}
      title={title}
      subtitle={
        station ?
          railRoutes.map((r) => r.label).join(" · ")
        : stopNumbers(place.codes)
      }
      status={
        state.future ?
          { tone: "estimated", text: "Projected from the timetable" }
        : realtime && snap.live ?
          { tone: "live", text: "Live where buses report GPS" }
        : { tone: "estimated", text: "Times estimated from the schedule" }
      }
      chips={place.routes.toSorted(byRouteNumber).map((r) => ({
        label: isBus(r) ? routeShortName(r) : r.label,
        color: colors(r),
        onSelect: go({ kind: "route", feed: r.feed, id: r.key }),
        action: `View route: ${r.label}`,
      }))}
      actions={actions}
      notLive={
        snap.live ? undefined : { ...state, onGoLive: () => engine.goLive() }
      }
      back={
        snap.back ?
          { label: snap.back, onBack: () => engine.back() }
        : undefined
      }
      onClose={() => engine.select(undefined)}
      footer={
        <>
          {rail ?
            <p>
              From the timetable.
              {has("train") ?
                " Trains on the map follow our inferred runs, which can differ by a minute or two."
              : ""}
            </p>
          : null}
          {has("bus") ?
            <p className={rail ? "mt-1" : undefined}>
              Buses: live where the bus reports GPS; otherwise from the
              timetable.
            </p>
          : null}
          {legendsFor(creditsFor(place.datasets)).map((l) => (
            <p key={l} className="mt-1">
              {l}
            </p>
          ))}
          {osmNode ?
            <a
              href={`https://www.openstreetmap.org/node/${osmNode}`}
              target="_blank"
              rel="noreferrer"
              className="mt-1 inline-block font-bold text-(--card-link)">
              View or edit on OpenStreetMap
            </a>
          : null}
        </>
      }>
      {place.partOf ?
        <CardSection title="Part of">
          <PlaceChip
            className="py-1.5"
            place={place.partOf}
            label={stationName(place.partOf.name)}
            onOpen={(p) => go(p)()}
          />
        </CardSection>
      : null}
      <AlertsSection
        engine={engine}
        snap={snap}
        alerts={place.alerts}
        title="Alerts"
        showLines={railRoutes.length > 1}
      />
      {sections.map((x) => (
        <DepartureList
          key={x.kind}
          title={when(
            sections.length > 1 || station ? NOUNS[x.kind] : "departures",
          )}
          groups={x.groups}
          shared={x.shared}
          clock={clock}
          parentOf={(s) =>
            s.within === undefined ? undefined : place.shared[s.within]
          }
          itemsFor={itemsFor}
          sharedItems={sharedItems}
          colors={colors}
          empty={
            sections.length > 1 ?
              `No ${NOUNS[x.kind]} leave here in the next two hours.`
            : "Nothing leaves here in the next two hours."
          }
          snap={snap}
        />
      ))}
    </InfoCard>
  );
};
