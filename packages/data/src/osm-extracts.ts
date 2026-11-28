// OSM data for the cycling map (packages/cycling-core/README.md#building-the-tiles). Geofabrik's
// extracts, downloaded where osmium runs (var/raw/osm-extracts/<extract>/YYYY-MM-DD.osm.pbf, named
// by the date of their data), and what osmium keeps of them for the cycling map, merged: an OPL
// file with way node locations, gzipped, and a pointer to the newest (var/raw/osm-cycling/:
// <date>-<first 8 of its sha256>.opl.gz, so a name always means the same bytes, and latest.json).
// GitHub Actions publishes those at data/osm/cycling/ for everyone else.

import { readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { CYCLING_PATHS, writeJson } from "./paths.ts";

const EXTRACT = /^(\d{4}-\d{2}-\d{2})\.osm\.pbf$/;
const CYCLING_OSM = /^(\d{4}-\d{2}-\d{2})-[0-9a-f]{8}\.opl\.gz$/;

/** The pointer to the newest cycling OSM file, beside it. */
export const CYCLING_OSM_POINTER = "latest.json";

/** Where the cycling OSM files are published, under the data root's parent. */
export const CYCLING_OSM_DATA_PATH = "data/osm/cycling";

/** An extract's name, from its URL (".../alberta-latest.osm.pbf" → "alberta"): its download directory. */
export const extractName = (url: string): string =>
  /([a-z0-9-]+)-latest\.osm\.pbf$/.exec(url)?.[1]
  ?? (() => {
    throw new Error(`${url}: not a …/<name>-latest.osm.pbf URL`);
  })();

/** Where they're fetched from by default: production's published data (CYCLING_OSM_FROM overrides it). */
export const CYCLING_OSM_FROM =
  process.env.CYCLING_OSM_FROM ?? "https://data.transitopia.org/";

/** latest.json: the newest cycling OSM file in its directory. */
export interface CyclingOsmPointer {
  /** Its file name, beside the pointer: <date>-<sha256 prefix>.opl.gz. */
  file: string;
  /** When its OSM data is from: the oldest of its extracts' replication timestamps. */
  osmTimestamp: string;
  /** The extracts it was made from. */
  extracts: string[];
  bytes: number;
  sha256: string;
  generatedAt: string;
}

/** Files in `dir` matching `re`, newest first by the date in their name. */
async function dated(
  dir: string,
  re: RegExp,
): Promise<{ date: string; path: string }[]> {
  const files = await readdir(dir).catch(() => [] as string[]);
  return files
    .flatMap((f) => {
      const date = re.exec(f)?.[1];
      return date ? [{ date, path: join(dir, f) }] : [];
    })
    .sort((a, b) => (a.date < b.date ? 1 : -1));
}

/** An extract's downloads (by its name: extractName), newest first. */
export async function listExtracts(
  extract: string,
): Promise<{ date: string; path: string }[]> {
  return dated(CYCLING_PATHS.extracts(extract), EXTRACT);
}

/** Delete all but the newest `keep` downloads of an extract. */
export async function pruneExtracts(extract: string, keep: number) {
  for (const old of (await listExtracts(extract)).slice(keep))
    await rm(old.path, { force: true });
}

/** The newest cycling OSM file in `dir`, from its pointer; undefined if there's none. */
export async function readCyclingOsm(
  dir: string,
): Promise<{ pointer: CyclingOsmPointer; path: string } | undefined> {
  const raw = await readFile(join(dir, CYCLING_OSM_POINTER), "utf8").catch(
    () => undefined,
  );
  if (raw === undefined) return undefined;
  const pointer = JSON.parse(raw) as CyclingOsmPointer;
  return { pointer, path: join(dir, pointer.file) };
}

/** Point `dir`'s latest.json at a file in it, and delete all but the newest `keep` files. */
export async function writeCyclingOsmPointer(
  dir: string,
  pointer: CyclingOsmPointer,
  keep: number,
): Promise<void> {
  await writeJson(join(dir, CYCLING_OSM_POINTER), pointer, true);
  for (const old of (await dated(dir, CYCLING_OSM)).slice(keep))
    if (old.path !== join(dir, pointer.file))
      await rm(old.path, { force: true });
}
