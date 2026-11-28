// Fetch the newest published cycling OSM file (pipelines/extract-cycling-osm.ts, run and published
// daily by GitHub Actions) from data/osm/cycling/ at CYCLING_OSM_FROM (default
// https://data.transitopia.org/) into var/raw/osm-cycling/, checked against its pointer's
// sha256, unless it's there already. What building the tiles needs, without osmium.
//
//   tsx pipelines/fetch-cycling-osm.ts
//
// OSM data © OpenStreetMap contributors, ODbL.

import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  CYCLING_OSM_FROM,
  CYCLING_OSM_POINTER,
  CYCLING_OSM_DATA_PATH,
  readCyclingOsm,
  writeCyclingOsmPointer,
  type CyclingOsmPointer,
} from "@transitopia/data/osm-extracts.ts";
import { CYCLING_PATHS, log } from "@transitopia/data/paths.ts";

/** Cycling OPL files kept, newest first. */
const KEEP = 2;

async function get(url: URL): Promise<Response> {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url.href}: HTTP ${r.status}`);
  return r;
}

async function main() {
  const dir = CYCLING_PATHS.osm;
  const base = new URL(`${CYCLING_OSM_DATA_PATH}/`, CYCLING_OSM_FROM);
  const pointer = (await (
    await get(new URL(CYCLING_OSM_POINTER, base))
  ).json()) as CyclingOsmPointer;
  const local = await readCyclingOsm(dir);
  if (local?.pointer.sha256 === pointer.sha256) {
    log(`${local.path} is the newest (${pointer.osmTimestamp})`);
    return;
  }
  const url = new URL(pointer.file, base);
  log(`downloading ${url.href} (${pointer.osmTimestamp})`);
  const bytes = Buffer.from(await (await get(url)).arrayBuffer());
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (sha256 !== pointer.sha256)
    throw new Error(
      `${url.href}: sha256 ${sha256}, expected ${pointer.sha256}`,
    );
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, pointer.file), bytes);
  await writeCyclingOsmPointer(dir, pointer, KEEP);
  log(join(dir, pointer.file));
}

await main();
