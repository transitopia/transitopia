import { describe, expect, it } from "vitest";
import type { PlacesFile } from "@transitopia/shared/features.ts";
import { sharedStopCopies, sharedStopOwners } from "../src/plans.ts";
import {
  mergeStopStyles,
  type StopStyle,
} from "../src/layers/bus-frequency.ts";

const places = (
  feed: string,
  stops: Record<string, string>,
  homes?: Record<string, string>,
): { feed: string; places: PlacesFile } => ({
  feed,
  places: {
    format: 1,
    feed,
    version: "v",
    n: 1,
    stations: {},
    stops,
    routes: {},
    parents: {},
    ...(homes ? { homes } : {}),
    places: {},
    redirects: {},
  },
});

describe("sharedStopOwners (docs/DESIGN.md#shared-stops)", () => {
  // Innovation Dr at University Way: one feature in Kelowna's and Okanagan-Shuswap's feeds, Kelowna
  // its home.
  const kelowna = places("bc-transit-kelowna", {
    "140159": "st-467w2ke7-140159",
    "140001": "st-aaaaaaaa-140001",
  });
  const okanagan = places(
    "bc-transit-okanagan-shuswap",
    { "140159": "st-467w2ke7-140159", "150000": "st-bbbbbbbb-150000" },
    { "140159": "bc-transit-kelowna" },
  );

  it("draws a shared stop in its home feed only, whichever loaded first", () => {
    const expected = new Map([
      ["bc-transit-kelowna", new Map()],
      [
        "bc-transit-okanagan-shuswap",
        new Map([["140159", { feed: "bc-transit-kelowna", stop: "140159" }]]),
      ],
    ]);
    expect(sharedStopOwners([kelowna, okanagan])).toEqual(expected);
    expect(sharedStopOwners([okanagan, kelowna])).toEqual(expected);
  });

  it("draws it in the feed loaded first while its home isn't loaded", () => {
    const island = places(
      "bc-transit-vancouver-island",
      { "140159x": "st-467w2ke7-140159" },
      { "140159x": "bc-transit-kelowna" },
    );
    expect(
      sharedStopOwners([okanagan, island]).get("bc-transit-vancouver-island"),
    ).toEqual(
      new Map([
        ["140159x", { feed: "bc-transit-okanagan-shuswap", stop: "140159" }],
      ]),
    );
    expect(sharedStopOwners([okanagan]).get(okanagan.feed)).toEqual(new Map());
  });

  it("draws a feed's twins once, as the first in its places file (docs/DESIGN.md#twin-stops)", () => {
    // Calgary's NB Ogden Rd @ 34 Av SE: a sign for the 302 and one for the 24, one feature.
    const calgary = places("calgary-transit", {
      "5864": "st-pb0j07f5-5864",
      "9941": "st-pb0j07f5-5864",
      "5838": "st-68s9znz8-5838",
    });
    expect(sharedStopOwners([calgary]).get("calgary-transit")).toEqual(
      new Map([["9941", { feed: "calgary-transit", stop: "5864" }]]),
    );
  });

  it("lists the copies each feed draws", () => {
    const calgary = places("calgary-transit", {
      "5864": "st-pb0j07f5-5864",
      "9941": "st-pb0j07f5-5864",
    });
    expect(
      sharedStopCopies(sharedStopOwners([kelowna, okanagan, calgary])),
    ).toEqual(
      new Map([
        [
          "bc-transit-kelowna",
          new Map([
            [
              "140159",
              [{ feed: "bc-transit-okanagan-shuswap", stop: "140159" }],
            ],
          ]),
        ],
        [
          "calgary-transit",
          new Map([["5864", [{ feed: "calgary-transit", stop: "9941" }]]]),
        ],
      ]),
    );
  });
});

describe("mergeStopStyles (one tick from every feed's routes)", () => {
  const style = (s: Partial<StopStyle>): StopStyle => ({
    wait: Infinity,
    idle: false,
    dim: false,
    brand: -1,
    ...s,
  });
  const other = (s: Partial<StopStyle>) => ({
    style: style(s),
    sameFeed: false,
  });

  it("shows the best wait of every copy", () => {
    // Kelowna's routes every 30 min, Okanagan-Shuswap's 90 every 20.
    expect(mergeStopStyles(style({ wait: 30 }), [other({ wait: 20 })])).toEqual(
      style({ wait: 20 }),
    );
  });

  it("shows another feed's routes while its own are hidden or idle", () => {
    // Its own feed's routes all hidden: no wait, not idle.
    expect(mergeStopStyles(style({}), [other({ wait: 15 })]).wait).toBe(15);
    // Nothing runs in any copy, but a shown route stops there: idle.
    expect(mergeStopStyles(style({}), [other({ idle: true })]).idle).toBe(true);
    expect(
      mergeStopStyles(style({ idle: true }), [other({ wait: 15 })]).idle,
    ).toBe(false);
  });

  it("takes the focused route's copy while it's another feed's", () => {
    const merged = mergeStopStyles(style({ wait: 5, dim: true }), [
      other({ wait: 20 }),
    ]);
    expect(merged).toEqual(style({ wait: 20 }));
    expect(
      mergeStopStyles(style({ wait: 5, dim: true }), [
        other({ wait: 20, dim: true }),
      ]),
    ).toEqual(style({ wait: 5, dim: true }));
  });

  it("keeps a brand only where every copy is its own feed's and shows it", () => {
    expect(
      mergeStopStyles(style({ wait: 10, brand: 0 }), [other({ wait: 30 })])
        .brand,
    ).toBe(-1);
    const twin = { style: style({ wait: 10, brand: 0 }), sameFeed: true };
    expect(mergeStopStyles(style({ wait: 10, brand: 0 }), [twin]).brand).toBe(
      0,
    );
  });
});
