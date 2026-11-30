// Download a rail network's track from OpenStreetMap via Overpass (packages/transit-core/DESIGN.md#track-graph):
// every way of its kind of rail (network.json → osm.railway: railway=subway for the SkyTrain,
// light_rail for the CTrain; mainline, pockets, crossovers, yards) with node geometry, the
// railway=switch / buffer_stop nodes on them, stop positions, and platforms. Saved with a date so
// imports are reproducible: var/raw/osm/<network>/YYYY-MM-DD.json (and latest.json), for each
// --network <id> (default: every rail network).
//
// OSM data © OpenStreetMap contributors, ODbL.

import { mkdir, writeFile, copyFile } from "node:fs/promises";
import { join } from "node:path";
import {
  RAW_DIR,
  log,
  railNetworksArg,
  readNetwork,
} from "@transitopia/data/paths.ts";
import type { NetworkInfo } from "@transitopia/transit-core/config.ts";

const ENDPOINTS = [
  "https://overpass-api.de/api/interpreter",
  "https://overpass.kumi.systems/api/interpreter",
];

/**
 * Its track: every way of its kind of rail, plus route-relation member ways tagged
 * construction/disused (existing track under works; see import-osm.ts).
 */
function query(net: NetworkInfo): string {
  const [west, south, east, north] = net.bbox;
  // Overpass's order: [south, west, north, east].
  const bbox = [south, west, north, east].join(",");
  const r = net.osm.railway;
  return `[out:json][timeout:180];
relation["route"="${r}"](${bbox})->.routes;
way(r.routes)["railway"~"^(construction|disused)$"]->.works;
(
  way["railway"="${r}"](${bbox});
  .works;
)->.tracks;
(
  .tracks;
  node(w.tracks);
)->.trackAll;
(
  node["public_transport"="stop_position"]["${r}"="yes"](${bbox});
  node["railway"="stop"]["${r}"="yes"](${bbox});
  way["railway"="platform"](${bbox})(around.tracks:30);
  way["public_transport"="platform"]["${r}"="yes"](${bbox});
  relation["route"="${r}"](${bbox});
)->.extra;
(.trackAll; .extra;);
out body;
>;
out skel qt;`;
}

async function fetchNetwork(net: NetworkInfo) {
  const dir = join(RAW_DIR, "osm", net.id);
  await mkdir(dir, { recursive: true });
  let lastErr: unknown;
  for (const url of ENDPOINTS) {
    try {
      log(`${net.id}: querying ${url}`);
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "User-Agent": "Transitopia (+https://www.transitopia.org)",
        },
        body: new URLSearchParams({ data: query(net) }),
        signal: AbortSignal.timeout(240_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      const data = JSON.parse(text) as { elements: { type: string }[] };
      const date = new Date().toISOString().slice(0, 10);
      const out = join(dir, `${date}.json`);
      await writeFile(out, text);
      await copyFile(out, join(dir, "latest.json"));
      const counts: Record<string, number> = {};
      for (const e of data.elements) counts[e.type] = (counts[e.type] ?? 0) + 1;
      log(`Saved ${out}: ${JSON.stringify(counts)}`);
      return;
    } catch (e) {
      lastErr = e;
      log(`  failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  throw lastErr;
}

async function main() {
  const ids = new Set((await railNetworksArg()).map((n) => n.network));
  for (const id of ids) await fetchNetwork(await readNetwork(id));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
