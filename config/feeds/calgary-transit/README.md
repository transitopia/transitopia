# Calgary Transit

The City of Calgary's buses, MAX lines and CTrain (feed `calgary-transit`), Transitopia's first feed outside British Columbia ([issue #293](https://github.com/transitopia/transitopia/issues/293)). The map shows it wherever it's in view; the site's "Calgary" view (`apps/web/src/TransitMap/views.ts`) goes there.

| Path | What |
|---|---|
| `feed.json` | The feed: its GTFS and GTFS-realtime, request budget, time zone checks, station name rewrites; its operator (`config/operators/calgary-transit/`) |
| `routes.json` | Its overrides: the CTrain's names, colours and train length, the MAX lines' colours and bus length, and the school routes left out |
| Settings | Everything else comes from [config/defaults/](../../defaults/) and the [operator.json](../../operators/calgary-transit/operator.json), each with a source or "guess" and a cross-reference to [OPEN-QUESTIONS.md](OPEN-QUESTIONS.md) |

Drawn routes: every route in the feed but the school routes: the **CTrain**'s Red and Blue Lines track-level, on the [`ctrain` rail network](../../networks/ctrain/README.md) (from the timetable, run inference and the dispatcher: there's no CTrain real-time data), the **MAX** lines (Orange, Purple, Yellow, Teal, Green) in their own colours, and every other bus coloured by frequency. Buses are live from GTFS-realtime where the server polls it, estimated from the timetable otherwise.

## What we know

All on [data.calgary.ca](https://data.calgary.ca), keyless, checked 2026-11-27 (a Friday, around 15:00 and 19:00 MT).

| | URL | |
|---|---|---|
| Static GTFS | `https://data.calgary.ca/download/npk7-z3bj/application%2Fzip` | About 10 MB: 259 bus routes and 2 CTrain lines, 6,213 stops, `agency_timezone` `America/Edmonton` |
| Vehicle positions | `https://data.calgary.ca/download/am7c-qe3u/application%2Foctet-stream` | 320–540 buses; rewritten about every 30 s |
| Trip updates | `https://data.calgary.ca/download/gs4m-mdc2/application%2Foctet-stream` | About 1,900 trips and 1.6 MB a poll; cancelled trips as `CANCELED` |
| Alerts | `https://data.calgary.ca/download/jhgn-ynqj/application%2Foctet-stream` | About 25 alerts |

### Static timetable

- **No `feed_info.txt`.** `fetch-gtfs` writes one from the calendar (`feed.json` → `static.feedInfo`): the first version is `20261013-7d453bb2`, 2026-10-13 to 2026-12-20 ([packages/transit-core/DESIGN.md → Timetables](../../../packages/transit-core/DESIGN.md#timetables)).
- **The next schedule period is published in the same zip as the current one's last weeks.** On 2026-12-20 the zip held the current period's services from 2026-11-30 (`2026SE-…`, routes `…-20800`, the CTrain's `…-20786`) and the next period's from 2026-12-21 (`2026DE-…`, `…-20803` and `…-20799`), one day before it started; how far ahead it appears is OPEN-QUESTIONS #2. Each route is in `routes.txt` once per period, under each period's `route_id`, and six were renamed (10 City Hall/Southcentre → Macleod Trail; 12, 52, 81, 102, 127): the plan draws one route for both, named as in the later period ([packages/transit-core/DESIGN.md → Routes](../../../packages/transit-core/DESIGN.md#routes)).
- **`route_id`s carry a period suffix** that changes between periods (`93-20800`; the CTrain's `201-20786`), so routes are matched by name as everywhere. The MAX lines' short names are letters (`MO` MAX Orange, `MP`, `MY`, `MT`, `MG`), the 302 BRT's a number.
- **No `route_color`**: the colours are ours (`routes.json`, OPEN-QUESTIONS #5).
- **The CTrain is `route_type` 0**, drawn as the `light-rail` mode.
- **No parent stations.** CTrain platforms are named by direction, some with a note or a typo: `NB Anderson CTrain Station`, `EB 3 Street SW Station (Free Fare Zone)`, `NB Erlton / Stampede CTrain Staion`, `… Jubilee CTrain Stn`. `feed.json` → `stationNames` rewrites them so each station's platforms group into one: 46 stations, where the only pair still apart is `EB Downtown West-Kerby Station` and `WB Downtown-West Kerby Station`, to merge in the feature registry.
- **A stop per sign**: each route at a stop has its own sign, and each sign is its own stop with its own code (NB Ogden Rd @ 34 Av SE is 5864 for the 302 and 9941 for the 24, on one post). Bus stops of the same name within 8 m are one stop on the map, with every number on its card (`feed.json` → `sameNameStopsM`, [docs/DESIGN.md → Twin stops](../../../docs/DESIGN.md#twin-stops); OPEN-QUESTIONS #8). OpenStreetMap maps many as one node with several refs, separated by `;` or `|`.
- **Bus terminals**: `Saddletowne Terminal Stop H` and `North Pointe Terminal A` are read as bays ([Bus exchanges](../../../packages/transit-core/DESIGN.md#bus-exchanges)): Saddletowne's join its CTrain station, North Pointe is an exchange. Other terminals (`Tuscany Station - Rocky Ridge Terminal`, `Somerset Bridlewood Terminal`) and the bus stops at CTrain stations (`Brentwood LRT Station`) are ordinary stops.
- **School routes** (697–699, 700–899: 116 routes) are named for their schools and run about one trip a school day; left out for now (OPEN-QUESTIONS #7).

### Real time

- **Vehicle positions name only the trip**: no `route_id`, stop, bearing or speed, and a `timestamp` of 0. The server takes each bus's route from its trip in the static feed, and its time from the file's header ([packages/transit-core/DESIGN.md → Buses](../../../packages/transit-core/DESIGN.md#buses); how old fixes are: OPEN-QUESTIONS #1).
- **Trip updates and alerts name routes without the suffix** (`93`, `201`): `feed.json` → `realtime.routeId` says how a static id becomes that.
- **Alerts are HTML**: an empty `header_text`, and a `description_text` with the effect in a `<div data-effect="…">`, sometimes a `<b>` title, then `<p>` paragraphs and `<ul>` lists. The server turns them into plain text, with the title or first paragraph as the header and the effect from the markup.
- **Trip updates predict times, not delays**: each stop has an `arrival` and `departure` `time` and no `delay` (checked 2026-11-29: 1,101 trips, 286 of 287 buses' trips in the feed), and trips no `start_date`. The server works delays out against the timetable ([packages/transit-core/DESIGN.md → Buses](../../../packages/transit-core/DESIGN.md#buses)): 286 of 288 buses then had one, a median 28 s late (5th–95th percentile −165 to +455 s, Sunday 13:20).
- **Files are often cut short**: 10–40 % of trip-updates polls each hour got a file cut at a 4 KiB boundary (2026-11-30 to 12-01: 561,152 bytes of about 1.2 MB, say), with a `Content-Length` to match, and the cut file stays up for its whole 30 s; positions and alerts were cut a few times too. None that was cut decoded (no accepted file was a multiple of 4,096 bytes). The server retries a file that doesn't decode once the next version is up (`config/server/server.json` → `pollRetry`).
- **Evening predictions are a day ahead**: from about 17:00–18:00 to 23:00 local, predicted times carry the next day's date (a trip due at 20:28 on 2026-11-30 predicted for 20:25 on 12-01; recorded delays a median of about 86,450 s in those hours, 2026-11-30), likely the UTC date on a local time. The server counts a time more than half a day from the timetable from the day it was stamped on.
- **Connections to data.calgary.ca often stall**: Socrata's load balancer drops new connections (9 of 20 connects needed 1–3 SYN retransmits, one took 75 s, 2026-11-30), so some polls pass undici's 10 s connect timeout; they're retried a few seconds later. Each file redirects twice, ending at an S3 bucket in us-east-1, and trip updates (up to 1.7 MB) took 2–15 s to download, sometimes more (`config/server/server.json` → `fetchTimeoutS`).
- **No CTrain** in positions or trip updates; alerts name the Red and Blue Lines (routes `201`, `202`).

What's still assumed is in [OPEN-QUESTIONS.md](OPEN-QUESTIONS.md); when one is answered, update the config and move the answer here with its source.
