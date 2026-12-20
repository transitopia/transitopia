// Moving finished months of observed stop times to files (src/jobs/observed-export.ts): one gzipped
// CSV per feed and service date that Postgres's COPY reads back as it was, and the month's partition
// dropped only when the files hold every row. Skipped without TEST_DATABASE_URL (infra/compose.dev.yml).

import { copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "kysely";
import {
  createTestDb,
  TEST_DATABASE_URL,
  type TestDb,
} from "@transitopia/db/testing.ts";
import {
  ensurePartitions,
  ensurePartitionsFor,
} from "@transitopia/db/partitions.ts";
import {
  exportObservedStopTimes,
  OBSERVED_COLUMNS,
} from "../src/jobs/observed-export.ts";

const row = (
  feed: string,
  date: string,
  trip: string,
  seq: number,
  extra: Partial<Record<string, unknown>> = {},
) => ({
  feed_id: feed,
  service_date: date,
  trip_id: trip,
  stop_sequence: seq,
  stop_id: `s${seq}`,
  route_id: "r1",
  direction_id: 0,
  vehicle_id: "v1",
  scheduled_s: 30_000 + seq * 60,
  timepoint: seq === 1,
  observed_at: new Date(`${date}T15:00:${String(seq).padStart(2, "0")}Z`),
  precision_s: 20,
  stats_version: 2,
  feed_version: "v1",
  ...extra,
});

const partitions = async (db: TestDb["db"]) =>
  (
    await sql<{ name: string }>`
      select c.relname as name from pg_inherits i
      join pg_class c on c.oid = i.inhrelid
      join pg_class p on p.oid = i.inhparent
      where p.relname = 'observed_stop_times' order by 1`.execute(db)
  ).rows.map((r) => r.name);

describe.skipIf(!TEST_DATABASE_URL)("observed stop times export", () => {
  let t: TestDb;
  let dir: string;
  beforeAll(async () => {
    t = await createTestDb();
    dir = await mkdtemp(join(tmpdir(), "observed-export-"));
  });
  afterAll(async () => {
    await t?.drop();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  /** "Uploads" by copying into dir/remote/…. */
  const upload = async (file: string, dest: string) => {
    await mkdir(dirname(dest), { recursive: true });
    await copyFile(file, dest);
  };

  it("exports each finished month by feed and date, drops it, and leaves later months", async () => {
    await ensurePartitionsFor(
      t.db,
      Date.parse("2026-10-31T12:00:00Z"),
      Date.parse("2026-12-01T12:00:00Z"),
    );
    // Text that needs quoting, an empty string and nulls, to read back exactly.
    const rows = [
      row("translink", "2026-10-30", "t2", 1),
      row("translink", "2026-10-30", "t1", 2, {
        stop_id: 'a,"b"',
        vehicle_id: null,
      }),
      row("translink", "2026-10-30", "t1", 1, {
        direction_id: null,
        feed_version: null,
        route_id: "",
      }),
      row("bc-transit-victoria", "2026-10-31", "t9", 1),
      row("translink", "2026-11-01", "t1", 1),
      row("translink", "2026-12-01", "t1", 1),
    ];
    await t.db.insertInto("observed_stop_times").values(rows).execute();

    const remote = join(dir, "remote");
    const r = await exportObservedStopTimes({
      db: t.db,
      remote,
      until: "2026-12-01",
      stageDir: join(dir, "stage"),
      upload,
    });
    expect(r).toEqual({ months: ["2026-10", "2026-11"], files: 3, rows: 5 });
    const left = await partitions(t.db);
    expect(left).toContain("observed_stop_times_202612");
    expect(left).not.toContain("observed_stop_times_202610");
    expect(left).not.toContain("observed_stop_times_202611");

    const csv = gunzipSync(
      await readFile(
        join(remote, "observed-stop-times/translink/2026-10/20261030.csv.gz"),
      ),
    ).toString();
    // In primary key order; nulls empty, empty text and text with commas or quotes quoted, as
    // Postgres's COPY … (format csv, header) reads it back.
    expect(csv).toBe(
      [
        OBSERVED_COLUMNS.join(","),
        `translink,2026-10-30,t1,1,s1,"",,v1,30060,true,2026-10-30T15:00:01.000Z,20,2,`,
        `translink,2026-10-30,t1,2,"a,""b""",r1,0,,30120,false,2026-10-30T15:00:02.000Z,20,2,v1`,
        `translink,2026-10-30,t2,1,s1,r1,0,v1,30060,true,2026-10-30T15:00:01.000Z,20,2,v1`,
        "",
      ].join("\n"),
    );
    expect(
      gunzipSync(
        await readFile(
          join(
            remote,
            "observed-stop-times/bc-transit-victoria/2026-10/20261031.csv.gz",
          ),
        ),
      )
        .toString()
        .split("\n")[1],
    ).toMatch(/^bc-transit-victoria,2026-10-31,t9,1,/);
  });

  it("leaves a month that changes while it's exported, for the next run", async () => {
    await ensurePartitions(t.db, Date.parse("2027-03-15T12:00:00Z"), 0);
    await t.db
      .insertInto("observed_stop_times")
      .values([row("translink", "2027-03-02", "t1", 1)])
      .execute();
    await expect(
      exportObservedStopTimes({
        db: t.db,
        remote: join(dir, "remote2"),
        until: "2027-04-01",
        stageDir: join(dir, "stage"),
        upload: async (file, dest) => {
          await upload(file, dest);
          // A daily job writes to the month while it's being exported.
          if (!dest.includes("/2027-03/")) return;
          await t.db
            .insertInto("observed_stop_times")
            .values([row("translink", "2027-03-03", "t1", 1)])
            .execute();
        },
      }),
    ).rejects.toThrow(/changed during the export/);
    expect(await partitions(t.db)).toContain("observed_stop_times_202703");
  });
});
