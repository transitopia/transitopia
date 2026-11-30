import { describe, expect, it } from "vitest";
import {
  buildNetwork,
  type OsmNode,
  type OsmWay,
} from "../src/infra/network.ts";

// The flat double crossover north of Broadway-City Hall (OSM geometry): the diagonals meet at ~16°.
const pts: Record<number, [number, number]> = {
  1: [-123.1147, 49.265], // track A, north
  2: [-123.114719, 49.2637613], // A switch
  3: [-123.1147377, 49.263435], // A switch
  4: [-123.11476, 49.262], // track A, south
  5: [-123.1147556, 49.2635987], // diamond
  11: [-123.11476, 49.265], // track B, north
  12: [-123.114775, 49.2637617], // B switch
  13: [-123.114792, 49.2634371], // B switch
  14: [-123.11482, 49.262], // track B, south
};
const nodes = new Map<number, OsmNode>(
  Object.entries(pts).map(([id, [lon, lat]]) => [
    Number(id),
    {
      type: "node",
      id: Number(id),
      lon,
      lat,
      tags:
        [2, 3, 12, 13].includes(Number(id)) ? { railway: "switch" } : undefined,
    },
  ]),
);
const ways: OsmWay[] = [
  { type: "way", id: 100, nodes: [1, 2, 3, 4] },
  { type: "way", id: 200, nodes: [11, 12, 13, 14] },
  { type: "way", id: 300, nodes: [2, 5, 13], tags: { service: "crossover" } },
  { type: "way", id: 400, nodes: [3, 5, 12], tags: { service: "crossover" } },
];

describe("buildNetwork", () => {
  it("lets a diamond pass only straight across, not from one diagonal back onto the other", () => {
    const { fc } = buildNetwork(ways, nodes, new Map(), [], {
      source: "test",
      generatedAt: "",
    });
    const diamond = fc.features.find(
      (f) => f.properties.type === "node" && f.properties.osmNode === 5,
    )!;
    const p = diamond.properties as { kind: string; turns: [string, string][] };
    expect(p.kind).toBe("crossing");
    const pairs = p.turns.map((t) =>
      t
        .map((e) => e.split(".")[0]!)
        .sort((a, b) => a.localeCompare(b))
        .join("-"),
    );
    // Each turn continues along the same diagonal (way 300 or 400).
    expect(pairs.sort()).toEqual(["w300-w300", "w400-w400"]);
  });
});

describe("buildNetwork's kind of rail", () => {
  const light: OsmWay[] = [
    {
      type: "way",
      id: 100,
      nodes: [1, 2, 3, 4],
      tags: { railway: "light_rail" },
    },
    {
      type: "way",
      id: 200,
      nodes: [11, 12, 13, 14],
      tags: { railway: "construction", construction: "light_rail" },
    },
  ];
  const works = (railway?: string) => {
    const { fc } = buildNetwork(
      light,
      nodes,
      new Map(),
      [],
      { source: "test", generatedAt: "" },
      railway,
    );
    return fc.features
      .filter((f) => f.properties.type === "segment")
      .map((f) => [
        (f.properties as { osmWay: number }).osmWay,
        Boolean((f.properties as { works?: boolean }).works),
      ]);
  };

  it("flags track of another kind as under works", () => {
    expect(new Set(works("light_rail").map(String))).toEqual(
      new Set(["100,false", "200,true"]),
    );
    // The SkyTrain's subway is the default: light rail there would be works.
    expect(works().every(([, w]) => w)).toBe(true);
  });

  it("takes a way's kind from viz:kind first (overrides.json → osm.kinds)", () => {
    const { fc } = buildNetwork(
      [
        {
          type: "way",
          id: 100,
          nodes: [1, 2, 3, 4],
          tags: { railway: "light_rail", service: "yard", "viz:kind": "tail" },
        },
      ],
      nodes,
      new Map(),
      [],
      { source: "test", generatedAt: "" },
      "light_rail",
    );
    const kinds = fc.features
      .filter((f) => f.properties.type === "segment")
      .map((f) => (f.properties as { kind: string }).kind);
    expect(new Set(kinds)).toEqual(new Set(["tail"]));
  });
});
