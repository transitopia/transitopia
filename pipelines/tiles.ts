// Build a local vector basemap: a PMTiles extract of the Protomaps daily planet build clipped to a
// region, plus the fonts and sprites the Protomaps style needs, so the app makes no third-party map
// requests at runtime. See packages/map-style/README.md and docs/DESIGN.md#feeds-operators-and-rail-networks.
//
//   tsx pipelines/tiles.ts                  # Metro Vancouver (the standalone transit viewer)
//   tsx pipelines/tiles.ts --region site    # the site's: BC, Alberta and Washington, ~3.3 GB
//   tsx pipelines/tiles.ts --assets-only    # fonts and sprites only
//   tsx pipelines/tiles.ts --force          # rebuild even if the output exists

import { execFile } from "node:child_process";
import { createWriteStream } from "node:fs";
import {
  access,
  chmod,
  mkdir,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { promisify } from "node:util";
import { RAW_DIR, PUBLIC_DIR, log } from "@transitopia/data/paths.ts";

const run = promisify(execFile);

const PMTILES_VERSION = "1.31.2";
const MAXZOOM = 15;

interface Region {
  out: string;
  /** [west, south, east, north] */
  bbox?: readonly [number, number, number, number];
  /** Osmosis .poly boundaries, together one GeoJSON MultiPolygon for `pmtiles extract --region`. */
  polys?: readonly string[];
}
const REGIONS: Record<string, Region> = {
  /** Covers UBC to Mission (WCE) and Lonsdale to Newton (R1). */
  vancouver: {
    out: "vancouver.pmtiles",
    bbox: [-123.32, 49.08, -122.2, 49.42],
  },
  /**
   * The site's basemap: where its feeds are (docs/DESIGN.md#feeds-operators-and-rail-networks),
   * Geofabrik's boundaries of British Columbia, Alberta (Calgary) and Washington (for Seattle), the
   * first two also the cycling map's (config/cycling/cycling.json). Named after nothing in
   * particular, so the file keeps its name as the area grows.
   */
  site: {
    out: "protomaps.pmtiles",
    polys: [
      "https://download.geofabrik.de/north-america/canada/british-columbia.poly",
      "https://download.geofabrik.de/north-america/canada/alberta.poly",
      "https://download.geofabrik.de/north-america/us/washington.poly",
    ],
  },
};
const FONTS = ["Noto Sans Regular", "Noto Sans Medium", "Noto Sans Italic"];

const BIN_DIR = join(RAW_DIR, "bin");
const TILES_DIR = join(PUBLIC_DIR, "tiles");
const ASSETS_DIR = join(PUBLIC_DIR, "basemap-assets");

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

async function download(url: string, dest: string): Promise<void> {
  const res = await fetch(url, {
    headers: { "User-Agent": "Transitopia (+https://www.transitopia.org)" },
  });
  if (!res.ok || !res.body)
    throw new Error(`Download failed (${res.status}): ${url}`);
  const tmp = `${dest}.part`;
  await pipeline(
    Readable.fromWeb(res.body as WebReadableStream),
    createWriteStream(tmp),
  );
  await rename(tmp, dest);
}

/** Use `pmtiles` from PATH if present, otherwise fetch the pinned go-pmtiles release. */
async function pmtilesBinary(): Promise<string> {
  try {
    await run("pmtiles", ["version"]);
    return "pmtiles";
  } catch {
    // Not on PATH.
  }
  const bin = join(BIN_DIR, "pmtiles");
  if (await exists(bin)) return bin;
  const os = { darwin: "Darwin", linux: "Linux" }[process.platform as string];
  const arch = { arm64: "arm64", x64: "x86_64" }[process.arch as string];
  if (!os || !arch)
    throw new Error(
      `No pmtiles binary for ${process.platform}/${process.arch}; install it manually`,
    );
  const name =
    os === "Darwin" ?
      `go-pmtiles-${PMTILES_VERSION}_${os}_${arch}.zip`
    : `go-pmtiles_${PMTILES_VERSION}_${os}_${arch}.tar.gz`;
  const url = `https://github.com/protomaps/go-pmtiles/releases/download/v${PMTILES_VERSION}/${name}`;
  await mkdir(BIN_DIR, { recursive: true });
  const archive = join(BIN_DIR, name);
  log(`Downloading ${url}`);
  await download(url, archive);
  await run("tar", ["-xf", archive, "-C", BIN_DIR, "pmtiles"]); // bsdtar (macOS) also reads zip
  await chmod(bin, 0o755);
  await rm(archive);
  return bin;
}

/** Most recent daily planet build (they appear some hours after midnight UTC). */
async function latestBuildUrl(): Promise<string> {
  for (let back = 0; back < 10; back++) {
    const d = new Date(Date.now() - back * 86_400_000)
      .toISOString()
      .slice(0, 10)
      .replaceAll("-", "");
    const url = `https://build.protomaps.com/${d}.pmtiles`;
    const res = await fetch(url, { method: "HEAD" });
    if (res.ok) return url;
  }
  throw new Error("No Protomaps build found in the last 10 days");
}

/** Osmosis .poly (one or more rings, `!`-prefixed holes) → GeoJSON MultiPolygon. */
export function polyToGeoJson(text: string): GeoJSON.MultiPolygon {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  const polygons: GeoJSON.Position[][][] = [];
  let ring: GeoJSON.Position[] | undefined;
  let hole = false;
  for (const line of lines.slice(1)) {
    if (!line) continue;
    if (line === "END") {
      if (!ring) break; // end of file
      if (hole) polygons.at(-1)?.push(ring);
      else polygons.push([ring]);
      ring = undefined;
    } else if (!ring) {
      hole = line.startsWith("!");
      ring = [];
    } else {
      const [x, y] = line.split(/\s+/).map(Number);
      ring.push([x!, y!]);
    }
  }
  return { type: "MultiPolygon", coordinates: polygons };
}

async function buildTiles(name: string, force: boolean): Promise<void> {
  const region = REGIONS[name];
  if (!region)
    throw new Error(
      `Unknown region "${name}" (known: ${Object.keys(REGIONS).join(", ")})`,
    );
  const out = join(TILES_DIR, region.out);
  if (!force && (await exists(out))) {
    log(`Tiles exist: ${out} (use --force to rebuild)`);
    return;
  }
  const bin = await pmtilesBinary();
  const src = await latestBuildUrl();
  await mkdir(TILES_DIR, { recursive: true });
  const area: string[] = [];
  if (region.bbox) area.push(`--bbox=${region.bbox.join(",")}`);
  if (region.polys) {
    // Neighbouring boundaries overlap a little (Geofabrik buffers them): the extract takes every
    // tile any polygon touches, so the overlap needs no union.
    const merged: GeoJSON.MultiPolygon = {
      type: "MultiPolygon",
      coordinates: [],
    };
    for (const url of region.polys) {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`Download failed (${res.status}): ${url}`);
      merged.coordinates.push(...polyToGeoJson(await res.text()).coordinates);
    }
    const geojson = join(RAW_DIR, `${name}-boundary.geojson`);
    await mkdir(RAW_DIR, { recursive: true });
    await writeFile(geojson, JSON.stringify(merged));
    area.push(`--region=${geojson}`);
  }
  log(`Extracting ${name} from ${src} (maxzoom ${MAXZOOM})…`);
  const tmp = `${out}.part`;
  await rm(tmp, { force: true });
  await run(bin, ["extract", src, tmp, ...area, `--maxzoom=${MAXZOOM}`], {
    maxBuffer: 64 * 1024 * 1024,
  });
  await rename(tmp, out);
  log(`Wrote ${out} (${((await stat(out)).size / 1e6).toFixed(1)} MB)`);
}

async function buildAssets(force: boolean): Promise<void> {
  const marker = join(ASSETS_DIR, "sprites", "v4", "light.json");
  if (!force && (await exists(marker))) {
    log(`Basemap assets exist: ${ASSETS_DIR}`);
    return;
  }
  const tarball = join(RAW_DIR, "basemaps-assets.tar.gz");
  await mkdir(RAW_DIR, { recursive: true });
  log("Downloading protomaps/basemaps-assets");
  await download(
    "https://codeload.github.com/protomaps/basemaps-assets/tar.gz/refs/heads/main",
    tarball,
  );
  const staging = join(RAW_DIR, "basemaps-assets");
  await rm(staging, { recursive: true, force: true });
  await mkdir(staging, { recursive: true });
  await run("tar", ["-xzf", tarball, "-C", staging, "--strip-components=1"]);
  await rm(ASSETS_DIR, { recursive: true, force: true });
  await mkdir(join(ASSETS_DIR, "fonts"), { recursive: true });
  await mkdir(join(ASSETS_DIR, "sprites"), { recursive: true });
  for (const font of FONTS)
    await rename(join(staging, "fonts", font), join(ASSETS_DIR, "fonts", font));
  await rename(
    join(staging, "sprites", "v4"),
    join(ASSETS_DIR, "sprites", "v4"),
  );
  await rm(staging, { recursive: true, force: true });
  await rm(tarball);
  const n = (await readdir(join(ASSETS_DIR, "fonts", FONTS[0]!))).length;
  log(
    `Installed ${FONTS.length} fonts (${n} glyph ranges each) and v4 sprites into ${ASSETS_DIR}`,
  );
}

async function main() {
  const args = process.argv.slice(2);
  const force = args.includes("--force");
  const i = args.indexOf("--region");
  await buildAssets(force);
  if (!args.includes("--assets-only"))
    await buildTiles(i >= 0 ? args[i + 1]! : "vancouver", force);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
