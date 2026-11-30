# Fixtures

Inputs CI's validators build from (`.github/workflows/checks.yml` → `validators`), committed because they can't be fetched pinned.

- `calgary-transit-ctrain.zip`: Calgary Transit's GTFS version `20261013-7d453bb2` (the schedule period 2026-10-13 to 2026-12-20, as `fetch-gtfs` archived it, with its `feed_info.txt`), trimmed to the CTrain's two routes (`route_type` 0) and the trips, stop times, stops, shapes and services they use. Calgary publishes only the current period, so there's no dated copy to fetch. It's for the `ctrain` rail network's validators; a plan built from it has no buses. Replace it deliberately, e.g. when the CTrain's timetable or stations change, by trimming a newer archived zip the same way: keep `routes.txt` rows with `route_type` 0, then the rows of every other file they reach.
