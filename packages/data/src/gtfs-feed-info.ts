// A feed_info.txt for a GTFS feed published without one (config/feeds/<feed>/feed.json →
// static.feedInfo: "calendar"): the validity range from its calendar, and a version from the start
// date and what the feed holds. Every reader downstream (fetch-gtfs's archive, build-schedule, the
// manifest) then works as for any other feed. See packages/transit-core/DESIGN.md#timetables.

import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import type { Readable } from "node:stream";
import yauzl from "yauzl";
import yazl from "yazl";
import { readCsv, zipSignature, type Row } from "./gtfs-zip.ts";

/** The first and last dates (YYYYMMDD) any service runs: calendar.txt's ranges and calendar_dates.txt's added dates. */
export async function calendarRange(
  zipPath: string,
): Promise<{ start: string; end: string } | undefined> {
  let start: string | undefined;
  let end: string | undefined;
  const widen = (from: string | undefined, to: string | undefined) => {
    if (!from || !to) return;
    if (start === undefined || from < start) start = from;
    if (end === undefined || to > end) end = to;
  };
  for await (const r of readCsv(zipPath, "calendar.txt")) {
    const days = [
      "monday",
      "tuesday",
      "wednesday",
      "thursday",
      "friday",
      "saturday",
      "sunday",
    ];
    // A service running on no weekday only counts through its added dates.
    if (days.some((d) => r[d] === "1")) widen(r.start_date, r.end_date);
  }
  for await (const r of readCsv(zipPath, "calendar_dates.txt"))
    if (r.exception_type === "1") widen(r.date, r.date);
  return start && end ? { start, end } : undefined;
}

/**
 * The feed_info.txt row for a feed without one: its calendar's range, and the version
 * "<start>-<hash>", the hash being of its files (`zipSignature`), so the same timetable always gets
 * the same version and a changed one a new version, even from the same start date.
 */
export async function feedInfoFromCalendar(zipPath: string): Promise<Row> {
  const range = await calendarRange(zipPath);
  if (!range) throw new Error(`${zipPath}: no service dates in its calendar`);
  const hash = createHash("sha256")
    .update(await zipSignature(zipPath))
    .digest("hex")
    .slice(0, 8);
  const [agency] = await collect(zipPath, "agency.txt");
  return {
    feed_publisher_name: agency?.agency_name ?? "",
    feed_publisher_url: agency?.agency_url ?? "",
    feed_lang: agency?.agency_lang ?? "",
    feed_start_date: range.start,
    feed_end_date: range.end,
    feed_version: `${range.start}-${hash}`,
  };
}

async function collect(zipPath: string, name: string): Promise<Row[]> {
  const rows: Row[] = [];
  for await (const r of readCsv(zipPath, name)) rows.push(r);
  return rows;
}

const csvField = (v: string) =>
  /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;

/** A fixed time for the added entry, so adding the same row to the same zip gives the same zip. */
const ENTRY_TIME = new Date("2000-01-01T00:00:00Z");

/** The zip at `src` copied to `dest` with `row` as its feed_info.txt (replacing any). */
export async function writeWithFeedInfo(
  src: string,
  dest: string,
  row: Row,
): Promise<void> {
  const out = new yazl.ZipFile();
  const done = pipeline(out.outputStream, createWriteStream(dest));
  const zip = await new Promise<yauzl.ZipFile>((resolve, reject) =>
    yauzl.open(src, { lazyEntries: true }, (err, z) =>
      err ? reject(err) : resolve(z!),
    ),
  );
  await new Promise<void>((resolve, reject) => {
    zip.on("entry", (entry: yauzl.Entry) => {
      if (entry.fileName === "feed_info.txt" || entry.fileName.endsWith("/"))
        return zip.readEntry();
      zip.openReadStream(entry, (err, stream) => {
        if (err) return reject(err);
        (stream as Readable).on("end", () => zip.readEntry());
        out.addReadStream(stream as Readable, entry.fileName, {
          mtime: entry.getLastModDate(),
        });
      });
    });
    zip.on("end", resolve);
    zip.on("error", reject);
    zip.readEntry();
  });
  const columns = Object.keys(row);
  out.addBuffer(
    Buffer.from(
      `${columns.map(csvField).join(",")}\n${columns.map((c) => csvField(row[c] ?? "")).join(",")}\n`,
    ),
    "feed_info.txt",
    { mtime: ENTRY_TIME },
  );
  out.end();
  await done;
}
