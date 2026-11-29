// npm run data:osm [-- --network <id>]: fetch each rail network's track from OpenStreetMap
// (fetch-osm.ts), then import it (import-osm.ts), with the same arguments for both
// (packages/transit-core/DESIGN.md#track-graph).

import { spawnSync } from "node:child_process";
import { join } from "node:path";

const args = process.argv.slice(2);
for (const script of ["fetch-osm.ts", "import-osm.ts"]) {
  const r = spawnSync(
    process.execPath,
    ["--import", "tsx", join(import.meta.dirname, script), ...args],
    { stdio: "inherit" },
  );
  if (r.status !== 0) process.exit(r.status ?? 1);
}
