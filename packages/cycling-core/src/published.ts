// The cycling map's published files (packages/cycling-core/README.md#published-files): under
// data/cycling/, the tiles named by their content, and the index naming the current ones, which the
// site reads first.

/** Where the cycling files are published, under the data root: data/cycling/…. */
export const cyclingDataPath = (file?: string) =>
  `data/cycling${file ? `/${file}` : ""}`;

/** The index, beside the files it names: the one cycling file clients poll (cached for 5 minutes). */
export const CYCLING_INDEX = "index.json";

/** index.json: the current cycling files. */
export interface CyclingIndex {
  /** The tiles, relative to the index: tiles/<hash>.pmtiles. */
  tiles: string;
  /** The OSM file they were built from (data/osm/cycling/<file>), and when its data is from. */
  osm: { file: string; timestamp: string };
  builtAt: string;
}
