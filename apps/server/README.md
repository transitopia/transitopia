# Transitopia server

The server behind `api.transitopia.org` (Node, TypeScript, [Hono](https://hono.dev)). It serves real-time data to the site for every feed, and on the leader it polls each feed's GTFS-realtime within its request budget ([docs/DESIGN.md → Feeds, operators and rail networks](../../docs/DESIGN.md#feeds-operators-and-rail-networks)), streams SeaBus AIS, records everything, re-dispatches each rail network (the SkyTrain) when its corrections change, and runs the scheduled jobs. How it fits with the rest: [docs/DESIGN.md](../../docs/DESIGN.md). Hosting and operations: [deployment/README.md](../../deployment/README.md#the-server-apitransitopiaorg).

```sh
# the local PostgreSQL (infra/compose.dev.yml), once
npm run db:up
# run using schedules only: no polling of real-time APIs
npm run server
# run with production's live data
RT_FORWARD_TO=https://api.transitopia.org npm run server
```

The server needs its database: `DATABASE_URL`, else the local one `npm run db:up` starts (`postgres://transitopia:transitopia@localhost:5433/transitopia`). It refuses to start without it. `npm run dev` uses the local server (`VITE_TRANSIT_API` defaults to `http://localhost:8787/`).

## API

```
GET /feeds/<id>/live                a feed's live sources, one response for everyone (below)
GET /feeds/<id>/days/<YYYYMMDD>/ais                 its vessels' AIS fixes recorded for a service date so far (TransLink's SeaBus)
GET /feeds/<id>/days/<YYYYMMDD>/changes             its bus trips cancelled or skipping stops, and bus route and train line alerts, for a service date
GET /feeds/<id>/days/<YYYYMMDD>/changes/<v>.json    a version of them (immutable)
GET /networks/<id>/live/dispatch    a rail network's live dispatch, one response for everyone (below)
GET /rt/history?feed=<id>&date=YYYY-MM-DD&hour=HH   a feed's recorded snapshots for one local hour (NDJSON, drawn routes only)
GET /rt/coverage?feed=<id>&from=ms&to=ms            a feed's recorder coverage intervals
GET /rt/status                      each feed's poller health and budget, AIS (no secrets)
GET /networks/<id>/dispatch                    a rail network's live dispatch: current patch version per service date
GET /networks/<id>/dispatch/<date>/<v>.json    a patch version (immutable)
GET /features/<key>[?date=YYYYMMDD]  a feature by ID or ref (below)
GET /healthz                        data freshness: 503 when polls (or trip updates' delays), AIS, the database or a daily job are stale, or the disk is nearly full
GET /auth/github/login, /auth/github/callback, /auth/me; POST /auth/logout     admin sign-in
/admin/api/*                        what /admin shows and changes (admins only)
```

`/rt/*`, `/feeds/*` and `/networks/*` are public, with CORS for everyone, and cached at Cloudflare's edge, so server load doesn't grow with visitors. The server serves every feed in `config/feeds/` (and polls those with real time) and every rail network in `config/networks/` (other ids are a 404).

Where `feed` is a parameter it's required (400 without one, 404 for a feed without real time). `/admin/api` and `/auth` allow only `ALLOWED_ORIGINS`.

## Leader

Exactly one process polls, records, dispatches and runs jobs: the leader (`src/leader.ts`), elected by a Postgres advisory lock. Other instances forward `/rt/*` to it (`ADVERTISE_URL`) and take over when it goes away. If the leader loses the lock's database connection, it exits so it can restart cleanly.

## Real-time service

`src/rt/service.ts`, `feed.ts`, `upstream.ts`, `recorder.ts`, `changes.ts`, `alerts.ts`, `ais.ts`. `RtService` runs one `FeedPoller` (`feed.ts`) per feed with real time; everything below is per feed unless it says otherwise.

- **One upstream poller per feed**: a loop per endpoint fetches positions, trip updates (delays, or predicted times made into delays against the timetable: [packages/transit-core/DESIGN.md → Buses](../../packages/transit-core/DESIGN.md#buses); cancellations, skipped stops) and alerts from the URLs in `config/feeds/<feed>/feed.json` → `realtime` (with its key, where it needs one) on the feed's time-of-day schedule (`realtime.poll`), regardless of how many clients are connected. Client requests never trigger upstream fetches; they read the latest cached snapshot. The schedule and the hard cap are described in [docs/DESIGN.md → Upstream request budget](../../docs/DESIGN.md#upstream-request-budget).
- **The request ledger** (`upstream_requests` with the feed id as `provider`) counts every attempt in the last 24 hours, including failures, and survives restarts: a restarted leader continues each feed's schedule from its last request instead of polling at once, and serves the last recorded snapshot meanwhile. `/rt/status` reports `budget`.
- **Backoff**: on upstream errors it keeps serving the last snapshot, marked `stale` with its age, and backs off: the interval doubles with each consecutive failure, up to 5 minutes (or the normal interval, if that's longer). A poll that fails in the network before any response (connecting, or the connection dropping; undici's "fetch failed", logged with its cause), or whose response doesn't decode, is first retried soon, a few times (`config/server/server.json` → `pollRetry`): Socrata's data.calgary.ca drops new connections often enough that some polls pass undici's 10 s connect timeout, and Calgary's files are often cut short for the 30 s each version is up, so an undecodable one is retried once the next version is; backing off from either made `/healthz` fail. A poll, download included, may take `fetchTimeoutS`. Retries spend budget too. Errors never include the request URL, which contains the key. Each feed's last success and last error are kept apart (`/rt/status` → `feeds`), so a positions poll can't hide a failing trip-updates feed. `delayCoverage` is the share of the latest positions' buses (on a trip) with a delay, 75–85 % normally for TransLink; `/healthz` fails when trip updates are stale (no success for 3 poll intervals) or it stays below `minCoverage` for `lowForS` (`/rt/status` → `lowCoverageForS`; the thresholds are `config/server/server.json` → `tripUpdatesHealth`, which a feed can override in `feed.json` → `realtime.tripUpdatesHealth`), which is how a feed that answers but no longer matches the positions shows up (seen from 04:00 on 2026-10-12). Coverage dropping below `minCoverage` (and recovering) is logged with how many of the buses' trips the last trip updates list at all, so a feed missing the trips tells itself apart from one listing them without a delay. Only polls with at least `minBuses` buses on a trip count: at the ends of service, the few buses out are signed on to trips the feed has already dropped or doesn't list yet (0 % in Kelowna around 00:20 and 05:00), and coverage dips for a few minutes as morning service builds up. A restarted leader continues the schedule instead of polling at once, so until trip updates' first success their age counts from when it started polling (`/rt/status` → `pollingForS`): a deploy doesn't fail the check, but a feed that stays down from the start still does. To tell an empty feed from one whose trip ids don't match the buses', each trip-updates poll is summarised against the trips in the latest positions poll (`/rt/status` → `tripFeed`: trips in the feed, with stop delays, matched both ways, the feed's age and size, and a few unmatched trip ids each way), and logged while fewer than `minCoverage` of the buses' trips are in it (with at least `minBuses` buses). Response sizes go to `upstream_requests.bytes`.
- **Recorder**: every poll is recorded for **every route**: to `rt_positions` (partitioned by day, with its `feed_id`) and to hourly files, `var/rt-history/<feed>/YYYY-MM-DD/HH.ndjson.gz`, one line per snapshot. `/rt/history` filters a closed hour to the routes we draw (and caches it). `/rt/coverage` returns the ranges where the recorder was running (gaps longer than the poll interval allows count as uncovered). A positions poll without vehicles is recorded but isn't coverage: an empty feed is an outage, not a report that no buses run (TransLink's was empty from 01:50 to 08:26 on 2026-10-23), so playback shows schedule estimates there, as the live view does (`packages/transit-map/src/rt.ts`, `liveSpan`). The nightly statistics count only polls with vehicles too. A missing `coverage.json` is rebuilt from the hour files when the recorder starts (delete it after changing what counts), as `npm run snapshot:pull` does after pulling hours.
- **Frozen GPS**: each poll's fixes go through a `FreezeWatch` (`packages/transit-core/src/rt/stale.ts`), which keeps each bus's current run of repeated positions, with the feed's stop positions (`stopPositions`, from the GTFS versions in service) to tell when its reported stop runs on far away. Each snapshot, live and recorded, carries the last real fix of every bus whose position is frozen (`frozen`, compact `f`), so a browser whose fixes begin partway through a freeze still estimates the bus from where it really was ([packages/transit-core/DESIGN.md → Buses](../../packages/transit-core/DESIGN.md#buses)). A restarted leader picks up the freezes in its last recorded snapshot; other runs under way then are taken to have begun at an unknown time.
- **Service changes**: each trip-updates and alerts poll updates the service date's cancelled trips, skipped stops and route alerts (bus routes and train lines, which the site shows as text: [packages/transit-core/DESIGN.md → Train alerts](../../packages/transit-core/DESIGN.md#train-alerts)), with when each was first and last seen (`trip_changes`, `alerts`, and `var/rt-history/<feed>/changes/YYYYMMDD.json`). They exist because the feeds forget a trip once it has run and an alert once it's over. Each state of a day is a version (a hash of its content): the live endpoint points to today's and yesterday's, and the server keeps the last few of each so a pointer a poll or two old still resolves.
- **AIS**: one WebSocket to aisstream.io (which allows 3 per account) for every feed whose vessels report AIS (`feed.json` → `ais`: TransLink's SeaBus, Hullo), subscribed to all their MMSIs and bounding boxes and reconnecting with backoff (`AisStream` in `src/rt/ais.ts`); each fix goes to its vessel's feed (`AisFeed`), which keeps two days of fixes in memory, recorded every 10 s (`ais_fixes` and `var/ais-history/`). Each fix keeps the time of the batch it was recorded in, which is how the day files and the live window meet (below). Matching happens in the browser ([packages/transit-core/DESIGN.md → SeaBus AIS](../../packages/transit-core/DESIGN.md#seabus-ais)).
- Polling needs `RT_POLL=1`, for every feed, keyless ones (BC Transit) included. Without it, keys in `.secrets` or the environment are ignored: only production polls, because the key's budget is shared.

## Live endpoints

The transit map polls one live endpoint per feed it shows, `GET /feeds/<id>/live` (`liveFeed()` in `src/rt/service.ts`), and one per rail network those feeds run on, `GET /networks/<id>/live/dispatch` (`liveDispatch()`); the format is `packages/transit-core/src/rt/live.ts`. Each is the same for every visitor and every view showing the feed, so the edge shares it, and has a section per live source, keyed by source id: a feed's `vehicles` and `changes` where it has real time, and `ais` where its vessels report AIS (TransLink's); a network's `dispatch`. Each has a `kind` so a reader takes the ones it understands.

- **Inline, in compact formats**: the latest positions poll (`vehicles`, the `/rt/history` line format, with frozen buses' last real fixes, sent only while not stale) and a trailing window of AIS batches (`ais`, `encodeFixes` rows). Each data section has its own `status` (`ok`, `stale`, `unavailable`) and `error`, so a stalled AIS stream doesn't mark the buses stale.
- **Pointers**: service changes and dispatch patches are a version per service date with the path of an immutable file, fetched only when the version changes.
- **AIS window and day files**: the window holds the batches recorded in `feed.json` → `ais.liveWindowS` up to the latest batch with fixes (`from`, exclusive, to `to`). A date's earlier fixes come from its day file (`/feeds/<id>/days/<date>/ais`, complete through its `to`, cached 60 s, or a day once the date is over). Both count by batch time, so a browser whose day file reached a window's `from` has every fix; if not (the tab slept), it refetches the day file.
- **Caching**: the body holds no request time or ages, so it only changes with the data. It carries a weak `ETag`, and a matching `If-None-Match` gets a 304 (also through the proxies, which may append `-gzip` to it). `nextAt` is when the feed's next upstream poll or AIS batch with fixes is due (none for dispatch, which changes whenever a dispatch finishes); `max-age` runs until then, at most `config/defaults/rt.json` → `clientPollS`, and browsers poll shortly after it (`clientPollSlackS`), but no more often than every `clientPollS` and at least every `clientPollMaxS`.

## Live dispatch

`src/rt/dispatch.ts`. The leader runs a [dispatcher](../../packages/transit-core/DESIGN.md#dispatcher) per rail network, each for every date whose observations (its feed's observation sets) change (checked every `dispatchCheckS`), in the background. Each result is a version: a patch of the runs that differ from the published build, named by a content hash of its inputs, stored in `dispatch_versions` (by `network_id`) and `var/dispatch-history/<network>/`, and kept. `/networks/<id>/live/dispatch` and `/networks/<id>/dispatch` advertise the current version per date; `/networks/<id>/dispatch/<date>/<version>.json` serves a patch, cacheable forever. A restart reloads them.

A patch only fits the build it was dispatched against (`baseBuiltAt`), which is why this server also builds and publishes the transit data (the `data` job below).

## Jobs

`src/jobs/`. The leader checks every 5 minutes and runs whatever is due, one job at a time. `job_runs` (in `packages/db`) makes each (job, key) run once and retries failures on the next tick, so missed days are caught up after downtime; runs a previous leader left "running" are reset when a new leader starts. Local dates and hours in keys, and `dataBuildAt`, are in the server's zone (`config/server/recording.json` → `timezone`); service dates are each feed's own, in its zone, as are its recorded hour files and the dates retention compares them with.

| Job | Key | What |
|---|---|---|
| `partitions` | UTC date | Create the next days' and months' partitions |
| `retention` | local date | Drop raw rows older than `databaseRetentionDays` (14: partitions) and hour files older than `retentionDays` (60), with their archive copies |
| `daily` | feed:service date | A feed's observed stop times and per-route statistics for each finished service date whose raw rows are still in the database (`src/jobs/daily.ts`, with `packages/transit-core/src/rt/observed.ts` and `stats.ts`). `npm run stats -- <YYYYMMDD>` reruns one. |
| `data` | local date | With `BUILD_DATA=1`, at `dataBuildAt`: build the transit data (the pipelines, in a child process) with the corrections from the database, with the cycling map's tiles ([packages/cycling-core → Published files](../../packages/cycling-core/README.md#published-files)), publish it to `DATA_PUBLISH_REMOTE` (compressed: `src/jobs/publish.ts`, [deployment/README.md → Transit data](../../deployment/README.md#transit-data-datatransitopiaorg); cycling files the index no longer names are deleted there after two weeks) and the transit overview tileset to `MAPS_PUBLISH_REMOTE` ([packages/transit-core/DESIGN.md → Overview tiles](../../packages/transit-core/DESIGN.md#overview-tiles)), archive new GTFS feeds, reconcile them into the feature registry ([below](#feature-reconciliation)), load the bike routes and give them IDs ([Cycling routes](#cycling-routes)), and write the places files and the day's public export ([docs/DESIGN.md → Published features](../../docs/DESIGN.md#published-features)) before publishing. Also runs at once, under the key `<local date>-initial`, whenever a feed has nothing published (a new server, a feed just added, or a deploy that moved the published data), even if the day's build already ran; that one keeps bus profiles younger than `recording.json` → `initialBuildProfileMaxAgeH`. After publishing, it removes each feed's published directories the build no longer has (versions a newer one shadows: [Timetables](../../packages/transit-core/DESIGN.md#timetables)). Each step's time is logged. |
| `places` | registry state | With `BUILD_DATA=1`: whenever the registry changes (an admin's `features` command, a reconciliation), rewrite the places files whose content changed and publish them with their index |
| `observed` | local date | With `ARCHIVE_REMOTE`: move each finished month of observed stop times to gzipped CSV files there and drop its partition (`src/jobs/observed-export.ts`, [docs/DESIGN.md → Retention and statistics](../../docs/DESIGN.md#retention-and-statistics)) |
| `archive` | local hour | Copy closed recordings to `ARCHIVE_REMOTE` |

Backups run in their own container (`infra/backup/`) and record themselves in `job_runs`. `/healthz` fails when a daily job (statistics, data build, backup, the observed stop times' export) failed in the last 3 days or hasn't succeeded for 36 hours. Its `disk` check fails when the disk holding `var/` is fuller than `config/server/server.json` → `diskMaxUsed` (85 %; in production the VM's one disk, which also holds the database).

## Feature reconciliation

Feature reconciliation is the process of matching GTFS features like bus stops to our permanent IDs, like `st-g36cf3hr-50913`, minting new IDs as needed.

`src/features/` ([docs/DESIGN.md → Feature IDs](../../docs/DESIGN.md#feature-ids)). After the data build records new GTFS versions in `gtfs_feeds`, `reconcileFeeds` takes in every version of every feed not yet reconciled, in `seq` order, one transaction each (holding an advisory lock, so the CLI and the server never write at once): it reads the version's every stop and route from its zip (`packages/data/src/gtfs-features.ts`; from `ARCHIVE_REMOTE` when it's no longer on disk), loads a snapshot of the registry (`registry.ts`), runs the pure matcher (`packages/transit-core/src/features/reconcile.ts`) and writes its decisions: new features, refreshed names and positions, ref ranges carried on or opened, and flags, and merges a feed's [twin stops](../../docs/DESIGN.md#twin-stops) minted apart. Then `mergeSharedExchanges` and `mergeSharedStops` merge exchanges and stops several feeds serve that were minted apart ([docs/DESIGN.md → Shared stops](../../docs/DESIGN.md#shared-stops)), logging each merge, and `linkOsmStops` gives stops their `osm-node:` refs from the OSM bus stops fetched with each feed's roads ([docs/DESIGN.md → OSM bus stops](../../docs/DESIGN.md#osm-bus-stops)). A feed's later versions wait for a version whose zip can't be found. From an empty registry this is the catch-up over every archived version. A failure is logged and doesn't stop the build from publishing; the next build tries again.

`npm run features` does the same locally, and has the containment tools until `/admin` has them:

```sh
npm run features -- pull                                                     # production's registry → local (WIPES the local one)
npm run features -- places                                                   # the places files from the local registry
npm run features -- reconcile [--feed <id>] [--skip-missing]   # IDs minted locally are throwaway
npm run features -- show stop:translink:50123                # a feature by ID or ref: refs, parent, stops
npm run features -- detach <stop> [<stop> …]                  # e.g. Blanca Loop's bays: not an exchange
npm run features -- retire <exchange>                         # once it has no stops
npm run features -- move <stop> <station or exchange>
```

Each change is recorded in `feature_changes`, and later builds keep it.

## Feature resolver

`GET /features/<key>` (`resolveKey` in `src/features/registry.ts`): a feature by ID (its name suffix ignored) or ref (percent-encoded), as JSON: `id`, `kind`, `name`, `suffix` (the canonical key is `<id>-<suffix>`), `status`, `operator`, `feed`, `parent`, `centroid`, `bbox` (of it and the stops inside it), `refs`, and `facts` (empty until facts exist). A merged feature's ID returns the feature it was merged into, with `redirectedFrom`. A ref names the feature it names today, or with `?date=YYYYMMDD` (GTFS refs) in the feed version in use that day. An unknown key is a 404. A bike route (`cr` ID or `osm-relation:` ref) is the registry's, with its `centroid` and `bbox` from its build ([Cycling routes](#cycling-routes)). An OSM ref with no feature is looked up in the latest cycling build (`src/features/cycling.ts`: the build's `lookup.json`, [packages/cycling-core → Lookup](../../packages/cycling-core/README.md#lookup), read again when a build replaces it): a path's chain or bike parking answers 200 with `unminted: true`, `key` (how the cycling tiles know it: a path's first way by id, whichever of its ways was asked for), `kind` (`cycling-way`, `bike-parking`), `name`, `centroid`, `bbox` and `refs`; otherwise it's a 404 with `{ "unminted": true }`. Only the leader, which runs the data build, has the lookup. Public, with CORS for everyone, `Cache-Control: public, max-age=3600` (the edge follows it: [deployment → The server](../../deployment/README.md#the-server-apitransitopiaorg)).

## Cycling routes

Bike routes ([packages/cycling-core → Bike routes](../../packages/cycling-core/README.md#bike-routes)) live in the database (`src/features/cycling-routes.ts`, `packages/db/migrations/008_cycling_one_area.sql`):

- **Loading**: after the data build has built the cycling tiles, the leader loads `var/cycling/routes.json` (`loadCyclingRoutes`), replacing the previous build's routes and their nesting (`cycling_builds`, `cycling_routes`, `cycling_route_members`), then reconciles the registry's cycling routes with them (`reconcileRoutes` in cycling-core): `cr` IDs minted for new relations, names following OSM unless an admin renamed one, routes no build has retired, and routes that come back made active again. One transaction holding the registry lock, before the public export. The same build isn't loaded twice, but the registry is reconciled every time (`features -- pull` replaces a local registry). `npm run features -- reconcile` does the same locally. Loading BC's 965 routes takes about 0.2 s.
- **`GET /cycling/routes/<key>`** (`cyclingRouteDetail`): a route card's data by `cr` ID (its name suffix ignored) or `osm-relation:` ref, as `CyclingRouteDetail`: `key` (the ID with its name suffix), `osmRelation`, `name` (OSM's `name`, else `ref`), `network`, `ref`, `bbox`, `lengthM`, `comfortM` (metres at comfort 0–4), `ferryM` (metres of ferry crossings, in `lengthM` but not `comfortM`), `parents` and `subroutes` (each `key`, `osmRelation`, `name`, `network`), `ancestors` (every route above it, nearest first, each once, so a path's card needs one request per route it's in) and `builtAt`. A retired route, or one in no build, is a 404. Public, with CORS for everyone, `Cache-Control: public, max-age=3600` (the edge follows it: [deployment → The server](../../deployment/README.md#the-server-apitransitopiaorg)).

## Admin API and sign-in

`src/auth.ts`, `src/app.ts`, `src/corrections.ts`. Admins sign in with GitHub: `/auth/github/login` redirects to GitHub (public profile only), and the callback creates a session and sends the browser to `<SITE_URL>/admin#token=…`. The site keeps the token and sends `Authorization: Bearer …`; only its SHA-256 is stored, and sessions last 30 days. Only logins listed in `ADMIN_GITHUB_LOGINS` can sign in, and removing a login revokes its access at once. Everyone else is anonymous for now.

`/admin/api` lists, saves and deletes observation sets (each applies as soon as it's saved), exports them in the file format, and reports status, health, recent jobs, every `daily` run within retention (observed stop rows and trips per service date) and the database's size per table (for [sizing](../../deployment/README.md#sizing)). Its requests and responses are zod schemas in [`@transitopia/shared/admin-api.ts`](../../packages/shared/README.md): `app.ts` checks its responses against them (`satisfies`) and parses request bodies with them, and `/admin` parses what it gets back.

Features (`/admin/api/features…`, `/admin/api/feature-flags…`, `src/features/registry.ts`): search, a feature's page (refs, parent, stops, flags, changes), and the registry's changes: a stop's parent (`POST …/features/<id>/parent`), retire, merge (`…/merge` with `into`: its refs and stops move, its ID redirects; never into a merged feature), a new exchange of some stops (`POST …/features/exchange`), and resolving a flag. Each change is recorded in `feature_changes` with the admin, and the `places` job republishes what it touched.

`ADMIN_DEV_TOKEN` signs anyone presenting it in as an admin, for local development; the server refuses to start with it unless `PUBLIC_URL` is local.

## Settings

From the environment (`src/env.ts`; production values in `infra/.env.example`):

| Variable | |
|---|---|
| `DATABASE_URL` | PostgreSQL (required; default: the local one, `npm run db:up`) |
| `RT_POLL=1` | Poll every feed's GTFS-realtime and aisstream.io (production only) |
| `RT_FORWARD_TO` | Forward `/rt/*` to another server instead of polling (local development) |
| `ADVERTISE_URL` | How followers reach this process if it becomes the leader |
| `PUBLIC_URL`, `SITE_URL` | This server's public URL (for the sign-in callback), and the site's |
| `ALLOWED_ORIGINS` | Origins allowed to call `/admin/api` and `/auth` (`*` matches one subdomain label) |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `ADMIN_GITHUB_LOGINS` | Admin sign-in |
| `ADMIN_DEV_TOKEN` | A fixed admin token, local only |
| `JOBS` | Run the leader's jobs (default on) |
| `BUILD_DATA=1`, `DATA_PUBLISH_REMOTE`, `MAPS_PUBLISH_REMOTE`, `ARCHIVE_REMOTE` | Build and publish the transit data; rclone destinations for it, the transit overview tileset and the archive |
| `TRANSLINK_API_KEY`, `AISSTREAM_API_KEY` | Upstream keys (or `.secrets`); used only with `RT_POLL=1` |

The server refuses to start on outdated time zone data (`timezoneChecks` in each `feed.json`). It upserts the `operators`, `feeds` and `rail_networks` tables from the files when it starts (`src/sources.ts`; the import and statistics tools do too, since rows of a feed or network reference it). Its own settings, the same for every feed, are in [config/server/](../../config/server/): `server.json` (default port, live dispatch) and `recording.json` (retention, statistics, the daily data build); reconciliation's distances are in [config/features/reconcile.json](../../config/features/reconcile.json).

## Command-line tools

- `npm run db:import-history`: import `var/rt-history/<feed>/`, `var/{ais,dispatch}-history` into the database (idempotent: a poll counts as imported once its positions or fixes are there, so it fills in a restored developer snapshot, which has the polls without them).
- `npm run stats -- <YYYYMMDD> [--feed <id>]`: recompute a date's observed stop times and statistics (every feed with real time, or one).
- `npm run corrections -- export <dir> | import [<dir>] | pull`: move the rail network's corrections between the database and the file format, in a directory laid out like `config/` (its feed's `feeds/<feed>/observations/`).
- `npm run features -- pull | places | reconcile | show | move | detach | retire`: the feature registry ([above](#feature-reconciliation)). `places` pulls production's registry first when the database has none.

Tests (`test/`) use a scratch database when `TEST_DATABASE_URL` is set.
