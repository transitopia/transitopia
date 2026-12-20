# CLAUDE.md

Guidance for working in this repo. The design is in [docs/DESIGN.md](docs/DESIGN.md) (architecture, principles, decisions), with each part's design next to its code: [apps/web](apps/web/README.md), [apps/server](apps/server/README.md), [packages/db](packages/db/README.md), the transit engine in [packages/transit-core/DESIGN.md](packages/transit-core/DESIGN.md) (track graph, run inference, dispatcher, buses, AIS), [packages/transit-map](packages/transit-map/README.md), the cycling map in [packages/cycling-core](packages/cycling-core/README.md), [pipelines](pipelines/README.md) and [deployment](deployment/README.md). Read the relevant one before making structural changes. What we know about how the SkyTrain runs is in its rail network's [config/networks/skytrain/README.md](config/networks/skytrain/README.md), and the assumptions still open in its [OPEN-QUESTIONS.md](config/networks/skytrain/OPEN-QUESTIONS.md); the SeaBus, West Coast Express and TransLink's buses are in [config/feeds/translink/README.md](config/feeds/translink/README.md) and its [OPEN-QUESTIONS.md](config/feeds/translink/OPEN-QUESTIONS.md); Hullo's ferry in [config/feeds/hullo/README.md](config/feeds/hullo/README.md); Calgary Transit in [config/feeds/calgary-transit/README.md](config/feeds/calgary-transit/README.md); likewise for BC Transit's [Greater Victoria](config/feeds/bc-transit-victoria/README.md), [Central Okanagan](config/feeds/bc-transit-kelowna/README.md) and [Fraser Valley](config/feeds/bc-transit-fraser-valley/README.md) feeds and its merged feeds (`config/feeds/bc-transit-*/README.md`). Feeds, operators and rail networks: [docs/DESIGN.md → Feeds, operators and rail networks](docs/DESIGN.md#feeds-operators-and-rail-networks). Planned work is in GitHub issues.

## Layout

npm workspaces ([docs/DESIGN.md → Repository layout](docs/DESIGN.md#repository-layout)). Cross-workspace imports use package specifiers (`@transitopia/transit-core/time.ts`); imports inside a workspace stay relative.

| Path | What |
|---|---|
| `apps/web/` | The transitopia.org SPA: React 19, Vite, Tailwind, wouter, MapLibre. `/transit` and `/cycling` share one map; the position is in `#map=z/lat/lng`, mode state in the query. |
| `apps/server/` | The server (api.transitopia.org): budgeted TransLink poller, AIS stream, recorder, live dispatch, scheduled jobs (statistics, retention, the daily data build), admin API. Hono; settings from the environment (`src/env.ts`). |
| `packages/db/` | PostgreSQL: SQL migrations, Kysely types (`schema.ts`), partitions, `job_runs`. Tests use a scratch database when `TEST_DATABASE_URL` is set. |
| `packages/transit-core/` | DOM-free engine: GTFS, track graph, run inference, dispatcher, playback, corrections, RT prediction. |
| `packages/transit-map/` | The transit engine on a host map: `TransitEngine.create(map, { dataBase, apiBase, theme, feeds })` (`engine.ts`; `feeds` are every feed, from the host, each loaded into a `FeedSlot` while its coverage is in view); clock, playback, WebGL layers, and a snapshot store React reads with `useSyncExternalStore`. No UI framework. |
| `packages/map-style/` | The site's Protomaps basemap (light and dark), fonts list and zoom helpers. |
| `packages/shared/` | Shared by web and server: the dataset registry (`datasets.ts`) behind the attribution control. |
| `pipelines/` | Build-time pipelines and validators. |
| `packages/data/` | Node-side data access shared by pipelines and the server: `src/paths.ts` is the one place that knows where data lives; GTFS zips, the track graph, dispatch contexts. Not for the browser. |
| `config/` | Committed, curated inputs, one package (`@transitopia/config`): `defaults/` (vehicles and real-time use everywhere), `server/` (the server's own: port, live dispatch, recording and statistics), `features/` (feature reconciliation), `cycling/` (`cycling.json`: the cycling map's OSM extract and classification), `operators/<id>/operator.json` (TransLink, BC Transit, Hullo, Calgary Transit, with overrides), `feeds/<id>/` (`feed.json`: GTFS and GTFS-RT, request budget, AIS, time zone checks, its operator; `routes.json`: what's drawn; `ferries/<route>.json`: a ferry route's berths and lanes (the SeaBus, Hullo); for TransLink `observations/`, `README.md`, `OPEN-QUESTIONS.md`), `networks/<id>/` (a rail network: `network.json`, `operations.json`, `dispatch.json`, `infrastructure/`; `README.md`, `OPEN-QUESTIONS.md`). Rail networks: `skytrain`, `ctrain`. Feeds: `translink`, `hullo`, `bc-transit-victoria`, `bc-transit-kelowna`, `bc-transit-fraser-valley`, and BC Transit's merged feeds `bc-transit-vancouver-island`, `-sea-to-sky`, `-sunshine-coast`, `-thompson-cariboo`, `-okanagan-shuswap`, `-kootenays`, `-northern-bc`, `-peace`, and its one-export `bc-transit-east-kootenay`; `calgary-transit`. There are no regions: the map loads feeds by viewport, and the site's named views (where `/transit` opens, "Go to …") are in `apps/web/src/TransitMap/views.ts`. |
| `packages/cycling-core/` | DOM-free cycling map logic shared by the pipeline and the site: OSM classification, joining ways into chains, the cycling tiles' schema (`src/tiles.ts`). Built daily in CI: osmium filters the OSM extract (`npm run extract:cycling-osm`, published at data.transitopia.org/data/osm/), then tippecanoe (`npm run build:cycling`). |
| `infra/` | Deployment: `compose.yml` (server, PostGIS, Caddy, backups), `server.Dockerfile`, `compose.dev.yml` (the local database). See `deployment/README.md`. |
| `var/` | Gitignored downloads, recordings and build output. The web dev server serves `var/public/` at `/dev-data/`. |

## Scope

- **Transit routes**: Metro Vancouver: Expo, Millennium, and Canada Lines (track-level); SeaBus and West Coast Express (shape-level); Hullo's ferry to Nanaimo (shape-level, its own feed); every bus route (the 99 B-Line and R1–R6 RapidBus in their own colours). Greater Victoria, Central Okanagan, the Fraser Valley and BC Transit's other systems (in eight merged feeds, and the East Kootenay's in Alberta's time zone): every bus route (the 95 Blink and 97 Okanagan RapidBus in their own colours). Calgary: every bus route but the school routes (the MAX lines in their own colours) and the CTrain's Red and Blue Lines (track-level light rail, on the `ctrain` rail network). Every route in a feed is drawn by default (`packages/transit-core/DESIGN.md#routes`); a feed's `routes.json` lists only overrides (track-level rail: the SkyTrain and the CTrain, labels, colours, brand colours, vehicle settings) and exclusions (TransLink's HandyDART).
- **Transit stack**: TypeScript, Vite, and MapLibre GL JS v6 with a PMTiles vector basemap (Protomaps, `packages/map-style`). Vehicles are drawn by our own WebGL2 custom layer (`packages/transit-map/src/layers/gl-polygons.ts`) using only MapLibre's public API. Don't reintroduce deck.gl: its MapLibre integration depends on private internals that v6 removed. The engine stays framework-free; React is for the site's chrome. MIT licensed.
- Desktop-first, but the map and time controls must work on phones. Keep chrome minimal.

## Ground rules

- **Never print, log, commit, or bundle the API keys.** They live in `.secrets` (`TRANSLINK_API_KEY=...`, `AISSTREAM_API_KEY=...`, gitignored). Only `apps/server/` and `pipelines/` read them. Browser code must never see them.
- **Never let client requests trigger TransLink API calls.** A single poller per feed fetches upstream on a time-of-day schedule within the feed's daily cap: TransLink's 1,000 requests a day (`config/feeds/<feed>/feed.json` → `realtime.poll`, enforced by a ledger: the `upstream_requests` table). Clients only read the cached snapshot. Don't add requests outside that budget, and don't assume fixes arrive every ~20 s: use the thresholds in `packages/transit-core/src/rt/budget.ts`. Only the leader polls, records, dispatches and runs jobs: a Postgres advisory lock (`apps/server/src/leader.ts`), and other instances forward `/rt/*` to it. **Only production polls TransLink** (the key's budget is shared). Feeds with no strict limits (BC Transit, Calgary Transit) may be polled from a local machine for tests and brief local runs: fetch them directly, or run the server with `RT_POLL=1` with no TransLink key (it then skips TransLink; an empty `TRANSLINK_API_KEY=` in the environment falls back to `.secrets`, so the key must be absent from both). Otherwise, locally use `RT_FORWARD_TO=https://api.transitopia.org` or point the site at production (`VITE_TRANSIT_DATA=https://data.transitopia.org/ VITE_TRANSIT_API=https://api.transitopia.org/ npm run dev`: set both, since live positions also depend on published data such as the nightly bus profiles (`rt-profile.<band>.bin`)).
- **Dispatching is central.** The signalling-aware dispatcher (`packages/transit-core/DESIGN.md` → Dispatcher) runs only at build time and in the server, and every visitor gets the same versioned result. A patch only fits the build it was dispatched against (`baseBuiltAt`), which is why the server builds and publishes the transit data itself. Browsers never run it, and client requests never trigger a dispatch.
- **Positions are a pure function of (plan, overlays, t).** Don't introduce frame-stepped simulation state. Seek, rewind, and fast-forward depend on this.
- **Every vehicle state carries provenance** (`observed | interpolated | estimated`) and a source. Never render an estimate as if it were observed.
- **`packages/transit-core/src/` stays DOM-free.** It's shared by pipelines, tests, the server and the browser; its tsconfig has no DOM lib.
- **Infrastructure is data.** Base geometry is imported from OSM (`tracks.generated.geojson`, don't hand-edit it). Fixes go in `config/networks/skytrain/infrastructure/overrides.json`. The result must pass `npm run validate:infra`.
- **Assumptions go in config** (`config/networks/<network>/`, a feed's files, an operator's or `config/defaults/`) with a comment citing the source or saying "guess", and a cross-reference to the matching item in an `OPEN-QUESTIONS.md` ("OPEN-QUESTIONS #N": the one beside the file, or its path when it's elsewhere; Metro Vancouver's numbers are shared by the SkyTrain's and TransLink's files, and stable). When a question is answered, update the config and move the answer, with its source, to the `README.md` beside that `OPEN-QUESTIONS.md`. No magic numbers in code. Each config file has a strict schema in `packages/transit-core/src/config.ts` (and `feed.json`, `network.json`): add a new setting there too, and load config with `parseConfig`/`parseFeed`/`parseNetwork` (or `readNetworkConfig`/`readFeed`/`readNetwork` in pipelines), never a cast.
- **Durable data references features by ID**, never by GTFS ids alone (they change between feed versions), and strings that name features take the two forms in `packages/shared/src/features.ts`: an ID (`sn-k3v9qd7m`, with an optional name suffix) or a ref (`gtfs-stop:translink:12034`). See `docs/DESIGN.md#feature-ids`.
- Select GTFS routes **by name** (`route_long_name` "Expo Line", `route_short_name` "099"/"R1"/"WCE"/"95", etc.), never by `route_id`. IDs change between feeds.
- **Per feed, per rail network.** What comes from a feed (plans, recordings, raw data, AIS, statistics, observations, SeaBus berths) is keyed by the feed id; what belongs to physical track (infrastructure, operations, dispatch) by the rail network (`config/networks/<id>/`, `data/networks/<id>/`, `network_id`). Never key data by an area. Settings resolve in layers: `config/defaults/`, the feed's operator, the feed and its routes (vehicles) (`readFeedConfig`). Track-level rail runs on rail networks (`railNetworks()`: each network with each feed on it; rail pipelines take `--network <id>`; the server runs a live dispatcher per network, each applying its feed's corrections). Service dates are `ServiceDate` (branded "YYYYMMDD"; `serviceDate()` where they enter). Agency quirks go behind adapters; keep GTFS handling generic.
- Timetables: support the current feed and every future feed. Pick the feed for a date via the manifest (newest feed covering that date). Versions a newer one covers on every date are shadowed: not built and not in the manifest (`shadowedVersions`).

## Track model notes

- Segments are OSM ways split at junctions (`w<wayId>.<n>`). Turns are derived from geometry (≤35° deviation passes straight through), so no per-switch tagging is needed; fix mistakes with `turns` in `overrides.json`.
- Platform mapping (`packages/transit-core/src/infra/platforms.ts`) is a global optimisation, not a nearest-track snap: route consistency + distinct tracks per numbered platform (except terminal arrival/departure berths) + every trip end must turn back or pull in to a yard. Debug it with `?debug=1` (segment ids, platform markers) and `npm run validate:infra`.
- Ferry geometry is data too: each ferry route's berths, lanes and default berth pair in `config/feeds/<feed>/ferries/<route>.json` (the SeaBus's keep-right lanes in `config/feeds/translink/ferries/seabus.json`, AIS overriding its pair per day; Hullo's lane traced from AIS in `config/feeds/hullo/ferries/nan-van.json`). `build-schedule` swaps them in for the GTFS shapes (`packages/transit-core/src/plan/ferry-berths.ts`), keeping pattern ids unchanged because movement files reference them. `build-schedule` rebuilds a feed's plans when one of them changes.
- Track with a future `opening_date` (e.g. the Broadway Extension) is left out of the base network until it opens.
- `overrides.json` also supports `addTrack` (GeoJSON track missing from OSM, joined by `packages/transit-core/src/infra/compose.ts` with the OSM import's topology code) and `patternPlatforms` (role-based pins for trips that terminate at vs pass through a station, for temporary operations such as the OMC4 works at Braid). Verify any added infrastructure on imagery before relying on it.

## Run inference notes (`packages/transit-core/src/movement/build.ts`)

- Trip times: SkyTrain/WCE/SeaBus trips are re-timed within ±45 s of GTFS (minute-rounded) in proportion to each hop's physical minimum time (`retime` in `schedule/engine.ts`). Without this, some hops are impossibly fast.
- Chaining: GTFS block successor first (only when it starts where the last trip ended and no earlier departure from that platform track is still unserved), else FIFO earliest feasible departure. Turnbacks choose between the GTFS departure platform (via tail/pocket/main reversals) and reversing in place, by cost.
- In-place turnbacks get stub berths by occupancy (`berth`/`arrive` overrides on trip events), pulled up to the buffer.
- Surplus trains at stub termini (would wait > `turnback.stubMaxLayoverS`, or every dead-ended berth is taken) pull in to the yard instead of queueing. Timing pull-ins into gaps between scheduled trains was tried and made no measurable difference, so it isn't implemented.
- Pull-outs/pull-ins avoid running against the normal direction of traffic (`yard.againstTrafficPenalty`); turnbacks have their own speed (`turnback.speedFactor`).
- Playback (`playback.ts`) is pure: (movement file, prepared plan, graph, t) → positions. Keep it that way.
- Debug with `npm run build:movements -- --verbose` (per-terminus chaining stats) and `npm run validate:plan` (conflict hot spots).

## Dispatcher notes (`packages/transit-core/src/dispatch/`, `packages/transit-core/DESIGN.md` → Dispatcher)

- `build:movements` runs inferred runs through the signalling simulation (moving block, junction locks, sections for track used both ways, stub berths). Its output is still a movement file; playback stays pure. `--no-dispatch` writes the timetable-only plan for comparison.
- Deadlocks are prevented by resource order (see `packages/transit-core/DESIGN.md` → Dispatcher, "Resource order"), not by the breaker. A "deadlock broken" line in `validate:plan` is a bug to look at: `DISPATCH_DEBUG=1` prints the waits-for chain, `DISPATCH_TRACE=<run> DISPATCH_TRACE_FROM=<s> DISPATCH_TRACE_TO=<s>` traces one train.

## Corrections

- Observations (`packages/transit-core/src/corrections/`) reference **service date + GTFS trip_id** or **stop + time**, never inferred run ids.
- **Where corrections live:** in production, the database (`observation_sets`), edited at `/admin`; a set applies as soon as it's saved, with no review step (`docs/DESIGN.md` → Corrections). The server and its tools require the database (locally `npm run db:up`; `DATABASE_URL` defaults to it). The files (`config/feeds/translink/observations/`) are imported on a new database and are what local pipeline runs (`npm run data`) read; `npm run corrections -- export|import|pull` moves them between the two.
- SkyTrain: `railInputs()` turns them into dispatcher anchors (a stop at a time), cancellations, consists and parked trains. The dispatcher re-dispatches the date centrally (`build:dispatch` → `var/public/data/networks/skytrain/dispatch/<date>.json`, a patch of the runs that changed); playback marks positions observed within 90 s of a sighting and interpolated where times moved. Browsers never reconcile rail observations.
- Timetable vehicles (SeaBus, WCE, buses without RT): `reconcileScheduled()` in the app, as before.
- Train alerts (SkyTrain and West Coast Express: track work, single-tracking, elevators) are shown as text only, from the feed's per-day service changes (`packages/transit-core/DESIGN.md#train-alerts`): they don't say which track stays open, so the timetable isn't re-planned from them. Those that change how a line runs (by GTFS-RT effect) go on the time bar and line cards; station notices (elevators, escalators, entrances) only on station cards.
- A future rail real-time adapter should emit `Observation`s rather than touch playback.
- **Every route is recorded** (hour files and `rt_positions`), drawn or not: vehicles on routes not drawn (excluded) get an untracked route key (`gtfs:<route_id>`), and every reader keeps only tracked ones, mapping keys recorded before a route was drawn to its key (`trackedOnly` in `packages/transit-core/src/rt/types.ts`; `/rt/history` filters). Raw data's rows leave the database after 14 days and its hour files after 60 (`config/server/recording.json`); before that, the nightly job derives observed stop times and per-route statistics (`packages/transit-core/src/rt/observed.ts`, `stats.ts`), kept indefinitely (finished months of observed stop times as files in the archive bucket, `apps/server/src/jobs/observed-export.ts`). Recompute a date with `npm run stats -- <YYYYMMDD>` (older than 14 days: `npm run db:import-history -- --from <date> --to <date>` first).
- Bus service changes from GTFS-RT (cancelled trips, skipped stops, detour alerts) are recorded per service date in `var/rt-history/<feed>/changes/` and served at `/feeds/<feed>/days/<date>/changes` (the feed's live endpoint, `/feeds/<feed>/live`, points to the current version). `packages/transit-core/src/rt/changes.ts` explains them; see `packages/transit-core/DESIGN.md` → Buses. TransLink sends detours only as alert text, so they aren't drawn.
- SeaBus AIS (`packages/transit-core/DESIGN.md` → SeaBus AIS): the RT leader streams aisstream.io and records to `var/ais-history/<feed>/` (vessels in `config/feeds/translink/feed.json` → `ais`); the browser turns fixes into `ScheduleCorrections` with `aisCorrections()` (`packages/transit-core/src/ais/match.ts`). Fixes anchor the timetable rather than being drawn raw, because they arrive in bursts.

## GTFS gotchas (verified against feed 26SEP_20260925)

- Times can exceed 24:00 and have a leading space: `" 5:05:00"`, `"25:30:00"`. Store as seconds since service-day start.
- Service days come from `calendar.txt` **and** `calendar_dates.txt`. `1` = weekday, `2` = Sat, `3` = Sun/holiday, plus supplementary IDs added by date (e.g. `1101` on Mon–Thu only). Holidays remove `1`.
- Rail `stop_times` reference **platform** stops (`"Waterfront Station @ Platform 2"`). Parents are `999xx` (Capstan = `99959`). Some Canada Line termini use `"… Station @ Canada Line"` with no platform number.
- Rail arrival equals departure (no dwell in the data). Dwell comes from config.
- `block_id` is **not** a physical train (Expo has ~133 weekday blocks). It's a hint only.
- `shape_dist_traveled` is in km.
- The undated `https://gtfs-static.translink.ca/gtfs/google_transit.zip` is the latest feed. Read `feed_info.txt` for the version and validity range.
- GTFS-RT (`https://gtfsapi.translink.ca/v3/{gtfsrealtime,gtfsposition,gtfsalerts}?apikey=…`) covers buses only (no SkyTrain, SeaBus, or WCE) and sends no CORS headers. Trip updates drop a trip once it has run, cancelled or not (seen 2026-09-29).

## Commands

Run from the repo root.

```sh
npm run dev              # the site (apps/web) at http://localhost:5173: /transit, /cycling
npm run db:up            # the local PostgreSQL (infra/compose.dev.yml), which the server and its tools use unless DATABASE_URL says otherwise
npm run server           # the server on :8787, which the site uses by default (schedule-only; RT_FORWARD_TO=https://api.transitopia.org for live data)
npm run db:import-history # var/{rt,ais,dispatch}-history → the database (idempotent) [-- --from YYYY-MM-DD --to YYYY-MM-DD]
npm run stats -- 20260928 # observed stop times + route statistics for a service date
npm run corrections -- export <dir> | import [<dir>] | pull   # corrections between the database and files
npm run features -- pull | places | reconcile | show <key> | move <stop> <place> | detach <stop>… | retire <key>…   # the feature registry (pull: production's IDs, wipes the local registry)
npm run publish:data -- <remote> # upload var/public/data as the server does (brotli-compressed, cache headers), for uploading a local build by hand
npm run snapshot:pull -- --from 2026-09-20 --to 2026-09-27 [--db]   # production recordings (+ DB snapshot) into var/ (needs rclone access to the archive)
npm test                 # vitest, every workspace (database tests need TEST_DATABASE_URL=postgres://transitopia:transitopia@localhost:5433/postgres)
npm run typecheck        # tsc in every workspace
npm run lint             # oxlint --type-aware, repo-wide; warnings fail it (and CI)
npm run format           # prettier (format-check in CI)
npm run build            # build every workspace that has a build
npm run data:gtfs        # fetch every feed's latest GTFS + build plans and manifests [-- --feed <id>]
npm run data             # transit + cycling: fetch-gtfs, build-schedule, build-infra, build-movements, …, build-cycling [transit|cycling|basemap …]
npm run tiles -- --region site # the site's basemap, var/public/tiles/protomaps.pmtiles (~3.3 GB: BC, Alberta, Washington) + fonts/sprites
npm run data:osm         # fetch OSM tracks + import → config/networks/<network>/infrastructure/*.generated.geojson (committed; then npm run data transit) [-- --network <id>]
npm run data:roads       # fetch OSM roads per feed → var/raw/osm-roads/<feed>/ (build-schedule then matches bus shapes and builds corridors)
npm run data:cycling     # the published cycling OSM file (~20 MB, from data.transitopia.org) + the cycling tiles → var/public/data/cycling/ (index.json, tiles/<hash>.pmtiles; tippecanoe)
npm run extract:cycling-osm # what data:cycling fetches, made locally: BC's and Alberta's Geofabrik extracts filtered by osmium and merged → var/raw/osm-cycling/ (osmium-tool, ~2.5 GB RAM; GitHub Actions runs it daily)
npm run build:infra      # publish tracks + per-feed platform mapping to var/public/data
npm run build:plan-tiles # each plan's lines as vector tiles (tippecanoe ≥ 2.17: brew install tippecanoe), named in plan.json
npm run build:overview-tiles # every feed's routes zoomed out → var/public/tiles/transit-overview-v<N>.pmtiles
npm run validate:infra   # graph / platform / routing / turnback / checklist checks
npm run build:movements  # infer + dispatch train runs → var/public/data/feeds/translink/<v>/movements/*.json [--verbose] [--no-dispatch] [--force] (kept while their inputs hash matches)
npm run validate:plan    # teleports (fail), conflicts, dispatch delays and broken deadlocks (report), fleet peaks; files that passed unchanged are skipped [--all]
npm run build:observations # validate + publish config/feeds/translink/observations/*.json (format in its README)
npm run build:dispatch   # re-dispatch dates with observations → var/public/data/networks/skytrain/dispatch/<date>.json + index.json
npm run build:rt-profile # learn bus travel-time profiles from var/rt-history/<feed> → var/public/data/feeds/<feed>/<v>/rt-profile.<band>.bin [-- --feed <id>]
npx tsx pipelines/eval-rt.ts [--test-last 3] [--set key=value] # replay recorded RT: prediction error and live-view jumps, old vs new
npx tsx pipelines/probe-ais.ts [--minutes 30] # record raw aisstream.io messages for the SeaBus fleet and summarise them
npx tsx pipelines/eval-gpx.ts [<file.gpx>]    # GPX ridden on a bus vs recorded RT, the profile and the live view (ground truth)
npx tsx pipelines/eval-ais.ts [YYYYMMDD]      # recorded SeaBus AIS vs the timetable: matches, lateness, vessels per block, berths
npx tsx pipelines/screenshot.ts out.png "/transit?date=2026-09-28T08:00:00-07&paused=1#map=14/49.28/-123.11" [--mobile] [--dark] [--pick expo]
```

## Workflow

- Formatting is prettier (config at the root) and linting is oxlint (`.oxlintrc.json`); a warning fails `npm run lint`, so fix it or, for a real false positive, disable the rule on that line with a comment saying why. Markdown, `config/` data and `var/` aren't prettier-formatted (`.prettierignore`).
- CI (`.github/workflows/checks.yml`) runs lint, format-check, typecheck, tests and builds, and both validators against pinned GTFS snapshots (TransLink's `FIXTURE_FEED_DATE`, and Calgary's CTrain in `pipelines/fixtures/`).
- Time zones come from the runtime's tzdata (via ICU), never hard-coded. BC moved to permanent UTC−7 in 2026 (tzdata 2026b), so older data gets every time after 2026-11-01 wrong by an hour: the time tests fail and the server refuses to start (`timezoneChecks` in each `config/feeds/<feed>/feed.json`). Homebrew's `node` uses Homebrew's icu4c, whose tzdata can lag Node's own builds: use an official Node build, or set `ICU_TIMEZONE_FILES_DIR` to a folder with current `.res` files from https://github.com/unicode-org/icu-data/tree/main/tzdata/icunew/<version>/44/le.
- Everything under `var/` is gitignored: `var/raw/gtfs/<feed>/`, `var/rt-history/<feed>/`, `var/ais-history/<feed>/`, `var/dispatch-history/<network>/`, `var/public/{data,tiles,basemap-assets}/`, `var/publish/data/` (the published data's compressed copies, staged for upload). Published data: `data/feeds/<feed>/` (manifest, plans, movements, profiles, observations) and `data/networks/<network>/` (tracks, dispatch).
- Browser-facing URLs (`/data/…`, `/tiles/…`) are paths under `var/public/`, not repo paths: published indexes store them as `data/…`.
- Database changes: add `packages/db/migrations/NNN_<name>.sql` (never edit one that's deployed) and the matching types in `packages/db/src/schema.ts`. The server applies migrations when it starts. Raw per-poll tables are partitioned by day; `Store` creates a missing partition on demand.
- Where the site reads its data: `apps/web/src/config.ts` (local defaults: `var/public` via `/dev-data/`) and `apps/web/.env.production`. `VITE_TRANSIT_API` defaults to the local server (`http://localhost:8787/`); set it empty and the engine makes no RT requests at all (schedules only).
- **The engine draws no lines of its own**: every route, corridor and track line is in the plan's tiles (`packages/transit-core/DESIGN.md#plan-tiles`), which it styles with feature state, global state and filters; a new property it styles on goes into `planTileFeatures` (and a plan rebuild). Below z10 the engine is hidden: the overview tileset shows every feed.
- Every map overlay re-adds its layers after a theme switch: depend on `useStyleGeneration()` (cycling) or call `engine.setTheme()` before the style swaps (transit). Declare what a mode draws with `useDatasets([...])` so the attribution control credits it.
- TypeScript is strict repo-wide (`tsconfig.base.json`: `exactOptionalPropertyTypes`, `erasableSyntaxOnly`, no unused locals): write optional properties as `x?: T | undefined` when `undefined` is passed explicitly, and no constructor parameter properties (Node's type stripping rejects them).
- Route colours, names and categories are baked into `plan.json` from the GTFS and the feed's `config/feeds/<feed>/routes.json` overrides. `build-schedule` rebuilds a plan when that file (or another config it reads) changes, or when its `PLAN_FORMAT` is bumped: bump it whenever the script writes something different from the same feed and config.
- After changing infrastructure, config, or pipeline code, rebuild and run both validators before calling the work done.
- For visual changes, run the app and look at it (`pipelines/screenshot.ts` drives the local Chrome; `window.transit` is a debug handle on /transit with `map`, `clock`, `slots()`, `store()`, `rt()`, `vehicles()`), especially at station zoom around Waterfront, Columbia/Sapperton, Commercial–Broadway, Lougheed, Edmonds (OMC 1), and Bridgeport, where the track work is densest. Check the phone layout too.
- Prefer small, reviewable commits per milestone step.
- Docs describe what's built: update the design doc next to the code you change (and `docs/DESIGN.md` → Decisions when a decision changes). Planned work, follow-ups and known limitations go in GitHub issues, not in docs or TODO comments. Code comments cite docs by path and section, e.g. `packages/transit-core/DESIGN.md#dispatcher`.
- Branches: work on feature branches forked from `main`; production (site and server) deploys from `prod` when `main` is merged into it and pushed (`deployment/README.md` → Branches).
- Preview builds: a few minutes after a branch is pushed, Cloudflare Pages serves its frontend at `https://<branch>.transitopia-web.pages.dev` (e.g. https://ux-overhaul.transitopia-web.pages.dev). Only the site is built: there's no test backend, so a preview reads production's published data and API (`apps/web/.env.production`), and server-side changes on the branch aren't in effect.
