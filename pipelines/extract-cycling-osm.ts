// What the cycling map needs from OpenStreetMap (packages/cycling-core/README.md#building-the-tiles):
// download each extract (config/cycling/cycling.json → extracts: Geofabrik's daily extracts of
// British Columbia, about 1.3 GB, and Alberta, about 0.4 GB), each checked against Geofabrik's .md5,
// keep each one's cycling ways, bike parking and bike routes with osmium (OSM_FILTERS), merge them
// (neighbouring extracts overlap at the border: osmium keeps one copy of each object) and add the
// ways' node locations, and write them as gzipped OPL: var/raw/osm-cycling/<date>-<sha256
// prefix>.opl.gz and latest.json pointing at it. GitHub Actions runs this daily and publishes the
// result (.github/workflows/build_cycling.yml), so building the tiles needs neither the extracts nor
// osmium (pipelines/fetch-cycling-osm.ts). Needs osmium-tool (OSMIUM names it if it isn't on the
// PATH) and about 2.5 GB of memory.
//
//   tsx pipelines/extract-cycling-osm.ts                        # download the extracts, then filter them
//   tsx pipelines/extract-cycling-osm.ts --extract <a.osm.pbf> [--extract <b.osm.pbf> …]
//                                                               # filter extracts already on disk
//
// OSM data © OpenStreetMap contributors, ODbL.

import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { createGzip } from "node:zlib";
import { OSM_FILTERS } from "@transitopia/cycling-core/classify.ts";
import {
  extractName,
  pruneExtracts,
  writeCyclingOsmPointer,
} from "@transitopia/data/osm-extracts.ts";
import { extractTimestamp, osmium } from "@transitopia/data/osmium.ts";
import {
  CYCLING_PATHS,
  log,
  readCyclingConfig,
} from "@transitopia/data/paths.ts";

/** Downloads kept per extract: they're large, and the OPL files are what's kept. */
const KEEP_EXTRACTS = 1;
/** Cycling OPL files kept, newest first. */
const KEEP_OPL = 2;

/** A transform that hashes what passes through. */
function hashing(hash: ReturnType<typeof createHash>): Transform {
  return new Transform({
    transform(chunk: Buffer, _enc, done) {
      hash.update(chunk);
      done(null, chunk);
    },
  });
}

/**
 * Download attempts per extract, and the pause before each retry (doubling). Geofabrik's server
 * sometimes answers 502/503 or refuses connections for a few minutes; this rides that out.
 */
const DOWNLOAD_ATTEMPTS = 5;
const RETRY_PAUSE_MS = 60_000;

/** An HTTP error that trying again won't fix (4xx but 408 and 429). */
class PermanentHttpError extends Error {}

function checkResponse(url: string, res: Response) {
  if (res.ok) return;
  const msg = `${url}: HTTP ${res.status}`;
  const transient =
    res.status >= 500 || res.status === 408 || res.status === 429;
  throw transient ? new Error(msg) : new PermanentHttpError(msg);
}

/** An error in one line: fetch's "fetch failed" says why only in its cause's code (ECONNREFUSED). */
function describe(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  const cause = e.cause;
  if (!(cause instanceof Error)) return e.message;
  const code = (cause as { code?: unknown }).code;
  return `${e.message} (${typeof code === "string" ? code : cause.message})`;
}

/** Download the extract, retrying failures that may pass (network, 5xx, a broken or changed file). */
async function download(url: string, dir: string): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await downloadOnce(url, dir);
    } catch (e) {
      if (e instanceof PermanentHttpError || attempt >= DOWNLOAD_ATTEMPTS)
        throw e;
      const pause = RETRY_PAUSE_MS * 2 ** (attempt - 1);
      const why = describe(e);
      log(
        `${why.includes(url) ? why : `${url}: ${why}`}; attempt ${attempt} of ${DOWNLOAD_ATTEMPTS}, trying again in ${pause / 1000} s`,
      );
      await new Promise((r) => setTimeout(r, pause));
    }
  }
}

/** Download the extract once (the URL redirects to a dated file, its checksum beside it); its path. */
async function downloadOnce(url: string, dir: string): Promise<string> {
  const res = await fetch(url);
  checkResponse(url, res);
  if (!res.body) throw new Error(`${url}: no body`);
  let expected: string | undefined;
  try {
    const md5Res = await fetch(`${res.url}.md5`);
    checkResponse(`${res.url}.md5`, md5Res);
    expected = (await md5Res.text()).trim().split(/\s+/)[0];
  } catch (e) {
    // Close the extract's response, which we won't read now.
    await res.body.cancel();
    throw e;
  }

  await mkdir(dir, { recursive: true });
  // osmium reads the format from the extension.
  const tmp = join(dir, `download.${process.pid}.tmp.osm.pbf`);
  try {
    log(`downloading ${res.url}`);
    const hash = createHash("md5");
    await pipeline(
      Readable.fromWeb(res.body as WebReadableStream<Uint8Array>),
      hashing(hash),
      createWriteStream(tmp),
    );
    const actual = hash.digest("hex");
    if (actual !== expected)
      throw new Error(`${res.url}: md5 ${actual}, expected ${expected}`);
    const date = (await extractTimestamp(tmp)).slice(0, 10);
    const path = join(dir, `${date}.osm.pbf`);
    await rename(tmp, path);
    return path;
  } finally {
    await rm(tmp, { force: true });
  }
}

async function main() {
  const given = process.argv.flatMap((a, i, all) =>
    all[i - 1] === "--extract" ? [a] : [],
  );
  const { extracts: urls } = await readCyclingConfig();
  const extracts =
    given.length ? given : (
      await Promise.all(
        urls.map((u) => download(u, CYCLING_PATHS.extracts(extractName(u)))),
      )
    );
  const timestamps = await Promise.all(extracts.map(extractTimestamp));
  // The merged file is as new as its oldest extract.
  const osmTimestamp = timestamps.reduce((a, b) => (b < a ? b : a));
  for (const [i, e] of extracts.entries()) log(`${e} (${timestamps[i]})`);

  const dir = CYCLING_PATHS.osm;
  await mkdir(dir, { recursive: true });
  const tmp = join(dir, `extract.${process.pid}.tmp`);
  const filtered = extracts.map((_, i) => `${tmp}.${i}.osm.pbf`);
  const merged = `${tmp}.osm.pbf`;
  const opl = `${tmp}.opl`;
  const gz = `${tmp}.opl.gz`;
  try {
    const t = Date.now();
    for (const [i, e] of extracts.entries())
      await osmium([
        "tags-filter",
        e,
        ...OSM_FILTERS,
        "--overwrite",
        `--output=${filtered[i]}`,
      ]);
    // Sorted inputs (tags-filter keeps the order); an object in both is kept once.
    await osmium(["merge", ...filtered, "--overwrite", `--output=${merged}`]);
    await osmium([
      "add-locations-to-ways",
      merged,
      "--overwrite",
      "--output-format=opl,add_metadata=false",
      `--output=${opl}`,
    ]);
    const hash = createHash("sha256");
    await pipeline(
      createReadStream(opl),
      createGzip({ level: 9 }),
      hashing(hash),
      createWriteStream(gz),
    );
    const sha256 = hash.digest("hex");
    const file = `${osmTimestamp.slice(0, 10)}-${sha256.slice(0, 8)}.opl.gz`;
    await rename(gz, join(dir, file));
    const { size } = await stat(join(dir, file));
    await writeCyclingOsmPointer(
      dir,
      {
        file,
        osmTimestamp,
        extracts: given.length ? given.map((e) => basename(e)) : urls,
        bytes: size,
        sha256,
        generatedAt: new Date().toISOString(),
      },
      KEEP_OPL,
    );
    log(
      `${join(dir, file)}, ${(size / 1e6).toFixed(1)} MB (${((Date.now() - t) / 1000).toFixed(0)} s)`,
    );
  } finally {
    for (const f of [...filtered, merged, opl, gz])
      await rm(f, { force: true });
  }
  if (!given.length)
    for (const u of urls) await pruneExtracts(extractName(u), KEEP_EXTRACTS);
}

await main();
