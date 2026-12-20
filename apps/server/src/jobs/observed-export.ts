// Moves finished months of observed stop times out of the database into files in the archive bucket
// (docs/DESIGN.md#retention-and-statistics). The table is partitioned by month; once no daily job can
// write to a month any more, each feed's service dates in it are written as gzipped CSV, one file per
// date, uploaded, checked against the table, and the month's partition is dropped:
//
//   <ARCHIVE_REMOTE>/observed-stop-times/<feed>/<YYYY-MM>/<YYYYMMDD>.csv.gz
//
// One file per date, so recomputing a date later (npm run stats, which recreates its month's
// partition) only replaces that date's file when the next run exports it again.

import { createWriteStream } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import { sql } from "kysely";
import type { Db } from "@transitopia/db/connect.ts";
import { run } from "@transitopia/data/exec.ts";

/**
 * The files' columns, named in their header: every column of observed_stop_times (whose own order
 * differs, after migrations), so loading a file back names them: \copy observed_stop_times (<header>)
 * from … with (format csv, header).
 */
export const OBSERVED_COLUMNS = [
  "feed_id",
  "service_date",
  "trip_id",
  "stop_sequence",
  "stop_id",
  "route_id",
  "direction_id",
  "vehicle_id",
  "scheduled_s",
  "timepoint",
  "observed_at",
  "precision_s",
  "stats_version",
  "feed_version",
] as const;

/** Rows read per query: keyset pages over the primary key keep memory flat. */
const PAGE = 20_000;

type Row = Record<(typeof OBSERVED_COLUMNS)[number], unknown>;

/**
 * One CSV field, as Postgres's COPY … CSV reads it back: null is empty, an empty string is quoted,
 * and so is any text with a comma, quote or line break.
 */
function csvField(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "object")
    throw new Error(`unexpected value ${JSON.stringify(v)}`);
  const s = String(v as string | number | boolean | bigint);
  return s === "" || /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

/** One feed's service date as CSV lines, header first, in primary key order. */
async function* csvLines(
  db: Db,
  partition: string,
  feedId: string,
  date: string,
  count: { rows: number },
): AsyncGenerator<string> {
  yield OBSERVED_COLUMNS.join(",") + "\n";
  let after: { trip: string; seq: number } | undefined;
  for (;;) {
    const { rows } = await sql<Row>`
      select ${sql.join(OBSERVED_COLUMNS.map((c) => sql.ref(c)))}
      from ${sql.table(partition)}
      where feed_id = ${feedId} and service_date = ${date}
        ${after ? sql`and (trip_id, stop_sequence) > (${after.trip}, ${after.seq})` : sql``}
      order by trip_id, stop_sequence
      limit ${PAGE}`.execute(db);
    if (!rows.length) return;
    let chunk = "";
    for (const r of rows)
      chunk += OBSERVED_COLUMNS.map((c) => csvField(r[c])).join(",") + "\n";
    count.rows += rows.length;
    yield chunk;
    const last = rows[rows.length - 1]!;
    after = { trip: String(last.trip_id), seq: Number(last.stop_sequence) };
    if (rows.length < PAGE) return;
  }
}

/** observed_stop_times' monthly partitions, as { name, month: "YYYY-MM" }, oldest first. */
async function monthlyPartitions(
  db: Db,
): Promise<{ name: string; month: string }[]> {
  const { rows } = await sql<{ name: string }>`
    select c.relname as name from pg_inherits i
    join pg_class c on c.oid = i.inhrelid
    join pg_class p on p.oid = i.inhparent
    where p.relname = 'observed_stop_times'
    order by c.relname`.execute(db);
  return rows.flatMap(({ name }) => {
    const m = /_(\d{4})(\d{2})$/.exec(name);
    return m ? [{ name, month: `${m[1]}-${m[2]}` }] : [];
  });
}

/** The first day after a "YYYY-MM" month, "YYYY-MM-DD". */
const monthEnd = (month: string) =>
  Temporal.PlainYearMonth.from(month)
    .add({ months: 1 })
    .toPlainDate({ day: 1 })
    .toString();

export interface ObservedExport {
  /** Months moved out of the database ("YYYY-MM"). */
  months: string[];
  /** Files uploaded. */
  files: number;
  rows: number;
}

/**
 * Export and drop every month of observed stop times that ends on or before `until` ("YYYY-MM-DD",
 * the first service date a daily job may still write). A month whose rows change while it's being
 * exported fails the run and is exported again by the next one; its files are replaced.
 */
export async function exportObservedStopTimes(opts: {
  db: Db;
  /** Where the files go: an rclone remote and path, or with `upload`, any prefix it understands. */
  remote: string;
  until: string;
  /** Where files are written before they're uploaded. */
  stageDir: string;
  /** Upload one file; the default copies it with rclone. */
  upload?: (file: string, dest: string) => Promise<void>;
  log?: (msg: string) => void;
}): Promise<ObservedExport> {
  const { db, remote, stageDir } = opts;
  const upload =
    opts.upload
    ?? ((file: string, dest: string) =>
      run("rclone", ["copyto", file, dest, "--s3-no-check-bucket"]).then(
        () => {},
      ));
  const out: ObservedExport = { months: [], files: 0, rows: 0 };
  for (const { name, month } of await monthlyPartitions(db)) {
    if (monthEnd(month) > opts.until) continue;
    const dates = (
      await sql<{ feed_id: string; service_date: string; n: number }>`
        select feed_id, service_date, count(*)::int as n from ${sql.table(name)}
        group by 1, 2 order by 1, 2`.execute(db)
    ).rows;
    await mkdir(stageDir, { recursive: true });
    for (const d of dates) {
      const file = join(
        stageDir,
        `${d.feed_id}-${d.service_date.replaceAll("-", "")}.csv.gz`,
      );
      const count = { rows: 0 };
      try {
        await pipeline(
          Readable.from(csvLines(db, name, d.feed_id, d.service_date, count)),
          createGzip({ level: 9 }),
          createWriteStream(file),
        );
        if (count.rows !== d.n)
          throw new Error(
            `${name}: ${d.feed_id} ${d.service_date} changed during the export (${d.n} rows, then ${count.rows})`,
          );
        await upload(
          file,
          `${remote}/observed-stop-times/${d.feed_id}/${month}/${d.service_date.replaceAll("-", "")}.csv.gz`,
        );
      } finally {
        await rm(file, { force: true });
      }
      out.files++;
      out.rows += d.n;
    }
    // Drop the month only if it still holds exactly what was uploaded.
    await db.transaction().execute(async (tx) => {
      await sql`lock table ${sql.table(name)} in access exclusive mode`.execute(
        tx,
      );
      const now = (
        await sql<{ feed_id: string; service_date: string; n: number }>`
          select feed_id, service_date, count(*)::int as n from ${sql.table(name)}
          group by 1, 2 order by 1, 2`.execute(tx)
      ).rows;
      if (JSON.stringify(now) !== JSON.stringify(dates))
        throw new Error(
          `${name} changed during the export; it's exported again next time`,
        );
      await sql`drop table ${sql.table(name)}`.execute(tx);
    });
    opts.log?.(
      `observed stop times ${month}: ${dates.length} files, ${dates.reduce((n, d) => n + d.n, 0)} rows exported; partition dropped`,
    );
    out.months.push(month);
  }
  return out;
}
