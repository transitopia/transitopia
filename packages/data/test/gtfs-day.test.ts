import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import yazl from "yazl";
import { serviceDate } from "@transitopia/transit-core/time.ts";
import { scheduledStopTimes } from "../src/gtfs-day.ts";

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "gtfs-day-test-"));
  const v = join(dir, "20261013-a");
  await mkdir(v);
  const z = new yazl.ZipFile();
  const files: Record<string, string> = {
    "feed_info.txt":
      "feed_publisher_name,feed_publisher_url,feed_lang,feed_start_date,feed_end_date,feed_version\nCT,https://example.com,en,20261013,20261218,20261013-a\n",
    "calendar.txt":
      "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\nwk,1,1,1,1,1,0,0,20261013,20261218\nsat,0,0,0,0,0,1,0,20261013,20261218\n",
    "calendar_dates.txt": "service_id,date,exception_type\nwk,20261127,2\n",
    "trips.txt":
      "route_id,service_id,trip_id\n93-1,wk,w1\n93-1,sat,s1\n93-1,wk,w2\n",
    "stop_times.txt":
      "trip_id,arrival_time,departure_time,stop_id,stop_sequence\nw1,25:00:00,25:00:30,b,2\nw1,24:50:00,24:50:00,a,1\ns1,08:00:00,08:00:00,a,1\nw2,09:00:00,09:00:00,a,1\n",
  };
  for (const [f, text] of Object.entries(files))
    z.addBuffer(Buffer.from(text), f);
  z.end();
  await pipeline(
    z.outputStream,
    createWriteStream(join(v, "google_transit.zip")),
  );
});
afterAll(() => rm(dir, { recursive: true, force: true }));

describe("scheduledStopTimes", () => {
  it("reads each date's trips' arrivals by stop sequence, sharing a trip's entry between dates", async () => {
    // Thursday 26th: weekday service; Friday 27th: weekday service removed; Saturday 28th.
    const thu = serviceDate("20261126");
    const fri = serviceDate("20261127");
    const sat = serviceDate("20261128");
    const wed = serviceDate("20261125");
    const m = await scheduledStopTimes("x", [wed, thu, fri, sat], dir);
    expect([...m.get(thu)!.keys()].sort()).toEqual(["w1", "w2"]);
    expect(m.get(fri)!.size).toBe(0);
    expect([...m.get(sat)!.keys()]).toEqual(["s1"]);
    const w1 = m.get(thu)!.get("w1")!;
    expect([...w1.seq]).toEqual([1, 2]);
    expect([...w1.s]).toEqual([24 * 3600 + 50 * 60, 25 * 3600]);
    expect(m.get(wed)!.get("w1")).toBe(w1);
  });

  it("leaves dates no version covers empty", async () => {
    const d = serviceDate("20270101");
    expect((await scheduledStopTimes("x", [d], dir)).get(d)!.size).toBe(0);
  });
});
