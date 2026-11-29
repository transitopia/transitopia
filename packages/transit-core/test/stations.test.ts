import { describe, expect, it } from "vitest";
import { groupStations, stationName } from "../src/plan/stations.ts";

// As config/feeds/calgary-transit/feed.json → stationNames.
const calgary = [
  { match: "^[NSEW]B ", replace: "" },
  { match: " \\(Free Fare Zone\\)", replace: "" },
  { match: " CTrain\\b", replace: "" },
  { match: " (?:Staion|Stn)$", replace: " Station" },
];

describe("station names", () => {
  it("takes the generic name from a stop name", () => {
    expect(stationName("Waterfront Station")).toBe("Waterfront");
    expect(stationName("Waterfront Station @ West Coast Express")).toBe(
      "Waterfront",
    );
    expect(stationName("Lonsdale Quay @ SeaBus")).toBe("Lonsdale Quay");
  });

  it("applies a feed's rules first", () => {
    const n = (s: string) => stationName(s, calgary);
    expect(n("NB Anderson CTrain Station")).toBe("Anderson");
    expect(n("SB Anderson CTrain Station")).toBe("Anderson");
    expect(n("EB 3 Street SW Station (Free Fare Zone)")).toBe("3 Street SW");
    expect(n("NB Erlton / Stampede CTrain Staion")).toBe("Erlton / Stampede");
    expect(n("SB Erlton / Stampede CTrain Station")).toBe("Erlton / Stampede");
    expect(n("WB Jubilee CTrain Stn")).toBe("Jubilee");
    // Spelled differently beyond that: merged in the feature registry, not here.
    expect(n("EB Downtown West-Kerby Station")).not.toBe(
      n("WB Downtown-West Kerby Station"),
    );
  });

  it("groups same-named platforms close together", () => {
    const groups = groupStations([
      { name: "Anderson", lon: -114.0726, lat: 50.9576 },
      { name: "Anderson", lon: -114.0724, lat: 50.9577 },
      { name: "Anderson", lon: -113.0, lat: 50.9577 },
    ]);
    expect(groups.map((g) => g.length)).toEqual([2, 1]);
  });
});
