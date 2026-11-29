// Download each feed's latest GTFS static zip (config/feeds/<feed>/feed.json → static.url), a dated
// snapshot where the provider keeps them, or the exports it merges (static.merge,
// packages/data/src/gtfs-merge.ts), with a feed_info.txt written for a feed without one
// (static.feedInfo, packages/data/src/gtfs-feed-info.ts), and archive it by feed_version under
// var/raw/gtfs/<feed>/<version dir>/google_transit.zip. Idempotent: an already-archived version is
// left alone, and so is a download with the same timetable as the newest archived version's: the
// same files, or the same minus the dates that have passed (BC Transit re-exports every day, under
// a new feed_version). See
// packages/transit-core/DESIGN.md#timetables.
//
//   tsx pipelines/fetch-gtfs.ts                              # every feed (config/feeds/), latest
//   tsx pipelines/fetch-gtfs.ts --feed translink             # one feed
//   tsx pipelines/fetch-gtfs.ts --feed translink --history 2026-09-25

import { createWriteStream } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import {
  feedInfoFromCalendar,
  writeWithFeedInfo,
} from "@transitopia/data/gtfs-feed-info.ts";
import { mergeGtfs } from "@transitopia/data/gtfs-merge.ts";
import { readCsvAll, zipSignature } from "@transitopia/data/gtfs-zip.ts";
import { archivedFeeds, type FeedZip } from "@transitopia/data/gtfs-day.ts";
import {
  rolloffDifference,
  zipSource,
} from "@transitopia/data/gtfs-rolloff.ts";
import {
  exists,
  feedPaths,
  log,
  readFeed,
  readFeeds,
} from "@transitopia/data/paths.ts";
import type { FeedInfo } from "@transitopia/transit-core/config.ts";
import { versionDir } from "@transitopia/transit-core/plan/types.ts";

export interface FetchedFeed {
  feed: string;
  version: string;
  start: string;
  end: string;
  path: string;
  isNew: boolean;
}

/** Download one GTFS zip to `dest`, refusing one without routes (BC Transit answers an unknown export with an empty feed). */
async function download(
  feed: FeedInfo,
  url: string,
  dest: string,
): Promise<void> {
  log(`${feed.id}: downloading ${url}`);
  const res = await fetch(url, {
    headers: { "User-Agent": "Transitopia (+https://www.transitopia.org)" },
  });
  if (!res.ok || !res.body)
    throw new Error(`${feed.id}: GTFS download failed: HTTP ${res.status}`);
  await pipeline(
    Readable.fromWeb(res.body as WebReadableStream),
    createWriteStream(dest),
  );
  if (!(await readCsvAll(dest, "routes.txt")).length)
    throw new Error(`${feed.id}: ${url} has no routes`);
}

/** The feed's latest GTFS at `dest`: downloaded, or each export it merges downloaded and merged. */
async function latest(feed: FeedInfo, dest: string): Promise<void> {
  if ("url" in feed.static) return download(feed, feed.static.url, dest);
  const parts = feed.static.merge.map((_, i) =>
    dest.replace(/\.zip$/, `-part${i}.zip`),
  );
  try {
    for (const [i, url] of feed.static.merge.entries())
      await download(feed, url, parts[i]!);
    const report = await mergeGtfs(parts, dest);
    for (const [file, n] of Object.entries(report.keptFirst))
      log(
        `${feed.id}: ${file}: ${n} records listed differently by two exports; kept the first's`,
      );
  } finally {
    for (const p of parts) await rm(p, { force: true });
  }
}

export async function fetchGtfs(
  feed: FeedInfo,
  url?: string,
): Promise<FetchedFeed> {
  const raw = feedPaths(feed.id).raw;
  await mkdir(raw, { recursive: true });
  const tmp = join(raw, `download-${process.pid}.zip`);
  await (url ? download(feed, url, tmp) : latest(feed, tmp));

  try {
    if ("feedInfo" in feed.static && feed.static.feedInfo === "calendar") {
      const withInfo = tmp.replace(/\.zip$/, "-info.zip");
      await writeWithFeedInfo(tmp, withInfo, await feedInfoFromCalendar(tmp));
      await rename(withInfo, tmp);
    }
    const [info] = await readCsvAll(tmp, "feed_info.txt");
    if (!info?.feed_version || !info.feed_start_date || !info.feed_end_date)
      throw new Error(
        `${feed.id}: downloaded feed has no feed_info.txt feed_version and dates`,
      );
    const version = info.feed_version;
    const found = {
      feed: feed.id,
      version,
      start: info.feed_start_date,
      end: info.feed_end_date,
    };
    const dest = join(raw, versionDir(version), "google_transit.zip");
    if (await exists(dest)) {
      log(`${feed.id}: feed ${version} already archived`);
      return { ...found, path: dest, isNew: false };
    }
    const newest = (await archivedFeeds(feed.id))[0];
    const same = newest && (await sameTimetable(newest, found, tmp));
    if (newest && same?.same) {
      log(
        `${feed.id}: feed ${version} has ${same.how} ${newest.version}; not archived`,
      );
      return {
        feed: feed.id,
        version: newest.version,
        start: newest.start,
        end: newest.end,
        path: newest.path,
        isNew: false,
      };
    }
    if (newest && same)
      log(
        `${feed.id}: feed ${version} differs from ${newest.version}: ${same.how}`,
      );
    await mkdir(join(raw, versionDir(version)), { recursive: true });
    await rename(tmp, dest);
    log(
      `${feed.id}: archived new feed ${version} (${found.start} → ${found.end})`,
    );
    return { ...found, path: dest, isNew: true };
  } finally {
    await rm(tmp, { force: true });
  }
}

/**
 * Whether a download has the same timetable as the newest archived version, for every date the
 * download covers: the same files (only feed_info.txt differs), or only past dates rolled off. If
 * not, `how` says what differs.
 */
async function sameTimetable(
  newest: FeedZip,
  found: { start: string; end: string },
  path: string,
): Promise<{ same: boolean; how: string }> {
  if (newest.end < found.end)
    return { same: false, how: `it runs to ${found.end}, not ${newest.end}` };
  if ((await zipSignature(newest.path)) === (await zipSignature(path)))
    return { same: true, how: "the same timetable as" };
  const diff = await rolloffDifference(
    await zipSource(newest.path),
    await zipSource(path),
  );
  return diff === undefined ?
      { same: true, how: "only past dates dropped from" }
    : { same: false, how: diff };
}

async function main() {
  const arg = (name: string) => {
    const i = process.argv.indexOf(name);
    return i >= 0 ? process.argv[i + 1] : undefined;
  };
  const only = arg("--feed");
  const history = arg("--history");
  const feeds = only ? [await readFeed(only)] : await readFeeds();
  if (history) {
    const [feed] = feeds;
    const historyUrl =
      feed && "historyUrl" in feed.static ? feed.static.historyUrl : undefined;
    if (!only || !feed || !historyUrl)
      throw new Error(
        "--history needs --feed <id>, for a feed with static.historyUrl",
      );
    await fetchGtfs(feed, historyUrl.replace("{date}", history));
    return;
  }
  // One feed failing (a provider down) doesn't stop the others; the build uses what's archived.
  let failed = 0;
  for (const feed of feeds)
    await fetchGtfs(feed).catch((e: unknown) => {
      failed++;
      log(`✖ ${e instanceof Error ? e.message : String(e)}`);
    });
  if (failed === feeds.length) process.exit(1);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
