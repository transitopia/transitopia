// Convert the OSM extract (pipelines/fetch-osm.ts) into our track model (packages/transit-core/DESIGN.md#track-graph):
//   config/networks/<network>/infrastructure/tracks.generated.geojson   in-service track (committed; don't hand-edit)
// for each --network <id> (default: every rail network).
//
// The network itself (segments, turns, stop positions) is built by packages/transit-core/src/infra/network.ts.

import { join } from "node:path";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import {
  RAW_DIR,
  log,
  networkPaths,
  railNetworksArg,
  readNetwork,
} from "@transitopia/data/paths.ts";
import type { NetworkInfo } from "@transitopia/transit-core/config.ts";
import { loadOverrides } from "@transitopia/data/infra.ts";
import {
  buildNetwork,
  type OsmNode,
  type OsmWay,
} from "@transitopia/transit-core/infra/network.ts";
import { addTrack } from "@transitopia/transit-core/infra/compose.ts";
import type { LineKey } from "@transitopia/transit-core/infra/types.ts";

interface OsmRelation {
  type: "relation";
  id: number;
  members: { type: string; ref: number; role: string }[];
  tags?: Record<string, string>;
}
type OsmElement = OsmNode | OsmWay | OsmRelation;

/** The line (route key) whose OSM route relation has this name (network.json → osm.lines). */
function lineMatcher(
  net: NetworkInfo,
): (name: string | undefined) => LineKey | undefined {
  const lines = Object.entries(net.osm.lines).map(
    ([key, re]) => [key, new RegExp(`^(?:${re})`, "i")] as const,
  );
  return (name) =>
    name ? lines.find(([, re]) => re.test(name))?.[0] : undefined;
}

function isFuture(tags: Record<string, string>, today: string): boolean {
  const d = tags.opening_date;
  // Existing track under works has a past start_date and a future (re)opening_date: it's current.
  const started =
    tags.start_date
    && tags.start_date <= today.slice(0, tags.start_date.length);
  return Boolean(d && d > today.slice(0, d.length) && !started);
}

/**
 * Track ways we model: its kind of rail (railway=subway, light_rail), plus existing track that OSM
 * marks as under construction/disused (e.g. the SkyTrain's Braid–Lougheed Expo track, "opening_date
 * 2027-06") when it is still a member of a current route relation. GTFS keeps scheduling both
 * tracks there, so we treat it as in service but flag it
 * (config/networks/skytrain/README.md#braid-and-the-omc4-works).
 */
function isTrack(
  w: OsmWay,
  railway: string,
  routeMembers: Set<number>,
): boolean {
  const t = w.tags ?? {};
  if (t.railway === railway) return true;
  const underWorks =
    (t.railway === "construction" && t.construction === railway)
    || (t.railway === "disused"
      && (t["disused:railway"] === railway || t.disused === railway));
  return underWorks && routeMembers.has(w.id);
}

async function importNetwork(net: NetworkInfo) {
  const NETWORK = net.id;
  const INFRA_DIR = networkPaths(NETWORK).infra;
  const lineOf = lineMatcher(net);
  const src = join(RAW_DIR, "osm", NETWORK, "latest.json");
  const raw = JSON.parse(await readFile(src, "utf8")) as {
    osm3s?: { timestamp_osm_base?: string };
    elements: OsmElement[];
  };
  const nodes = new Map<number, OsmNode>();
  const allWays = new Map<number, OsmWay>();
  const ways: OsmWay[] = [];
  const relations: OsmRelation[] = [];
  for (const e of raw.elements) {
    if (e.type === "node") {
      // `out skel` repeats nodes without tags; keep the tagged copy.
      const prev = nodes.get(e.id);
      if (!prev || (!prev.tags && e.tags)) nodes.set(e.id, e);
    } else if (e.type === "way") {
      // `out skel` also repeats ways without tags; keep the tagged copy.
      if (e.tags) allWays.set(e.id, e);
    } else relations.push(e);
  }
  const routeMembers = new Set<number>();
  for (const r of relations)
    if (lineOf(r.tags?.name))
      for (const m of r.members) if (m.type === "way") routeMembers.add(m.ref);
  const { osm: osmOverrides } = await loadOverrides(NETWORK);
  const include = new Set(osmOverrides.includeWays);
  const exclude = new Set(osmOverrides.excludeWays);
  for (const w of allWays.values())
    if (
      !exclude.has(w.id)
      && (include.has(w.id) || isTrack(w, net.osm.railway, routeMembers))
    )
      ways.push(w);
  // Kinds OSM's tags get wrong (kindOf reads viz:kind first).
  for (const { way, kind } of osmOverrides.kinds ?? []) {
    const w = allWays.get(way);
    if (!w) throw new Error(`overrides.json → osm.kinds: no OSM way ${way}`);
    w.tags = { ...w.tags, "viz:kind": kind };
  }
  const wayLines = new Map<number, Set<LineKey>>();
  for (const r of relations) {
    const line = lineOf(r.tags?.name);
    if (!line) continue;
    for (const m of r.members) {
      if (
        m.type !== "way"
        || (m.role !== "" && m.role !== "forward" && m.role !== "backward")
      )
        continue;
      (wayLines.get(m.ref) ?? wayLines.set(m.ref, new Set()).get(m.ref)!).add(
        line,
      );
    }
  }
  // OSM's opening_date is a local date, in the network's zone.
  const today = Temporal.Now.plainDateISO(net.timezone).toString();
  // Track with a future opening_date (e.g. the Broadway Extension) isn't in service yet.
  const current = ways.filter((w) => !isFuture(w.tags ?? {}, today));
  const stopNodes = [...nodes.values()].filter(
    (n) =>
      n.tags
      && (n.tags.public_transport === "stop_position"
        || n.tags.railway === "stop"),
  );
  const meta = {
    source:
      "OpenStreetMap (© OpenStreetMap contributors, ODbL) via Overpass; pipelines/import-osm.ts",
    ...(raw.osm3s?.timestamp_osm_base ?
      { osmTimestamp: raw.osm3s.timestamp_osm_base }
    : {}),
    generatedAt: new Date().toISOString(),
  };
  await mkdir(INFRA_DIR, { recursive: true });

  let base = buildNetwork(
    current,
    nodes,
    wayLines,
    stopNodes,
    meta,
    net.osm.railway,
  );
  // Track missing from OSM (overrides.addTrack), joined by coordinates.
  const overrides = await loadOverrides(NETWORK);
  if (overrides.addTrack) {
    const added = JSON.parse(
      await readFile(join(INFRA_DIR, overrides.addTrack), "utf8"),
    );
    const composed = addTrack(base.fc, added);
    composed.fc.metadata = {
      ...meta,
      note: `Includes ${added.features.length} added track pieces from ${overrides.addTrack}`,
    };
    base = composed;
  }
  await writeFile(
    join(INFRA_DIR, "tracks.generated.geojson"),
    `${JSON.stringify(base.fc)}\n`,
  );
  log(`${NETWORK}: tracks.generated.geojson: ${JSON.stringify(base.stats)}`);
}

async function main() {
  const ids = new Set((await railNetworksArg()).map((n) => n.network));
  for (const id of ids) await importNetwork(await readNetwork(id));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
