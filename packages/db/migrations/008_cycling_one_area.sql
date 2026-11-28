-- One cycling area (packages/cycling-core/README.md#bike-routes): the cycling map covers whatever
-- its extracts do (config/cycling/cycling.json → extracts: British Columbia and Alberta), so bike
-- routes are no longer kept per area. The tables are made again, empty: the server loads the
-- routes after the next data build. Their `cr` IDs are in the feature registry and stay.

drop table cycling_route_members;
drop table cycling_routes;
drop table cycling_builds;

-- The build the routes are from: one row.
create table cycling_builds (
  one boolean primary key default true check (one),
  osm_file text not null,          -- data/osm/cycling/<file>
  osm_timestamp timestamptz not null,
  built_at timestamptz not null,
  loaded_at timestamptz not null default now()
);

create table cycling_routes (
  relation_id bigint primary key,
  name text,
  ref text,
  network text,                    -- OSM's: lcn, rcn, ncn, icn
  -- Of its ways and its subroutes', each once; by comfort 0 (no bike facility) to 4, ferries aside.
  length_m integer not null,
  comfort_m integer[] not null check (cardinality(comfort_m) = 5),
  -- Its ferry crossings, in length_m but not comfort_m.
  ferry_m integer not null default 0,
  -- [west, south, east, north]; null when none of its ways are in the area.
  bbox double precision[] check (bbox is null or cardinality(bbox) = 4)
);

-- A route's subroutes (OSM relation members that are bike routes), in member order. A route can
-- be in several.
create table cycling_route_members (
  parent bigint not null references cycling_routes on delete cascade,
  child bigint not null references cycling_routes on delete cascade,
  position integer not null,
  primary key (parent, child)
);
create index on cycling_route_members (child);
