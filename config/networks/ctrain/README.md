# CTrain

The CTrain rail network: Calgary's Red and Blue Line light rail track, and how trains run on it (design: [docs/DESIGN.md → Feeds, operators and rail networks](../../../docs/DESIGN.md#feeds-operators-and-rail-networks)). Calgary Transit's feed ([config/feeds/calgary-transit/](../../feeds/calgary-transit/)) runs on it. It has no real-time data, so its trains are placed from the timetable, run inference and the dispatcher, with corrections from `/admin` as its only observations.

| Path | What |
|---|---|
| `network.json` | Its id, name, time zone, signalling, OSM tags (`railway=light_rail`, the lines' route relations), and its feed |
| `operations.json`, `dispatch.json` | Its settings, each with a source or "guess" and a cross-reference to [OPEN-QUESTIONS.md](OPEN-QUESTIONS.md): operations (layovers, turnbacks, yards, cars per run) and dispatch (signalling). Vehicles are the defaults' `light-rail` mode ([config/defaults/kinematics.json](../../defaults/kinematics.json)) with the routes' overrides ([routes.json](../../feeds/calgary-transit/routes.json)). |
| `infrastructure/` | The track: `tracks.generated.geojson` (imported from OSM by `npm run data:osm -- --network ctrain`; don't hand-edit), `overrides.json` (our fixes), `added-track.geojson` (track missing from OSM), `diagram-checklist.json` (yards and platforms that must exist) |

This page records what we've learned about how the CTrain runs, and where it came from. Questions still open are in [OPEN-QUESTIONS.md](OPEN-QUESTIONS.md).

## Track and stations

- **OSM** has both lines as route relations (`CTrain Red Line: …`, `CTrain Blue Line: …`, one per direction). It has the three yards (Anderson Garage, Haysboro Storage, the Oliver Bowen Maintenance Facility), crossovers, 199 switches, and two tracks beyond each end station (2026-11-29).
- **Platforms are named by direction** (`NB Anderson CTrain Station`, `EB 3 Street SW Station (Free Fare Zone)`), with no parent stations. The plan groups each station's platforms by name (`feed.json` → `stationNames`) and lists them on the station (`PlanStation.stops`). Run inference and platform mapping use that grouping to see where a train can turn, and keep a station's platforms on separate tracks.
- **7 Avenue downtown** has separate eastbound and westbound platforms, which the Red and Blue Lines share.
