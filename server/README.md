# Chicago transit display server

A small Rust/Axum server with a versioned, embedded Chicago place catalog, shared in-memory collectors, typed board responses, and optional address lookup. It runs without credentials and reports unconnected providers honestly. It never substitutes demonstrations for live data.

From the repository root (Rust 1.94):

```sh
cp server/.env.example server/.env
# Optional for local map lines. Docker runs the importer automatically.
cargo run --locked --release --manifest-path server/Cargo.toml --bin import-routes
cargo run --manifest-path server/Cargo.toml --bin near-and-next-server
```

`server/.env` and then `.env` are loaded without overwriting environment variables supplied by the shell. The default listener is `127.0.0.1:3001`. Vite proxies `/api`, `/catalog` and `/health` during frontend development. Optional `STATIC_DIR=dist` serves a built frontend with a SPA fallback; unknown API routes still return JSON 404. Relative paths resolve from the process working directory.

| Variable | Purpose |
| --- | --- |
| `CTA_GTFS_RT_API_KEY` | CTA GTFS Realtime key for both bus and rail |
| `GEOCODIO_API_KEY` | Geocodio v2 submitted-address search |
| `DIVVY_ENABLED=true` | Explicit opt-in to public Divvy GBFS after reviewing applicable terms |
| `BIND_ADDR` | Explicit local override. Otherwise Railway `PORT` binds on all interfaces, with loopback port 3001 for local development. |
| `STATIC_DIR` | Optional frontend build directory |

No provider key is needed in the browser. Protomaps tiles are configured by the frontend and have separate tile-plan terms.

## Railway setup

Use this repository's root Dockerfile. One always-on service serves the built website and the API on the same domain. The image binds Railway's injected `PORT` and drops to UID 10001 before starting the web process. [Railway has deprecated Config as Code](https://docs.railway.com/config-as-code). The existing `railway.toml` is a reference for legacy deployments. For a new service, set the following in the host.

| Deployment setting | Value |
| --- | --- |
| Build | Dockerfile at the repository root, default image entrypoint |
| Replicas | One, sleeping off |
| Persistent volume | Mount at `/data` before starting. Allow at least 2 GB for the pilot. |
| Health check | `/health/ready` with a 120-second timeout |
| Deployment drain | 20 seconds |
| Restart | On failure, up to 10 retries |

Two editions, the downloaded ZIP and SQLite's temporary tables can coexist during a refresh. Measure peak disk usage before choosing a longer-term allocation.

| Setting | First-release value |
| --- | --- |
| Runtime secrets | Set `CTA_GTFS_RT_API_KEY` and `CTA_DAILY_BUDGET` to the allowance available for this service. A shared key needs headroom for its other users. A zero budget pauses acquisition. Remove the CTA key to switch CTA cards to published schedules. |
| Files | The image sets `DATA_DIR=/data`, `SQLITE_TMPDIR=/data` and `STATIC_DIR=/app/dist`. |
| CTA map forecasts | Set `CTA_MOTION_DIR=/app/cta-motion` to enable the [model built into the image](../docs/cta-motion.md#production). It shares the existing Vehicle Positions feed and budget. |
| Optional providers | Shared mobility is included in the browser by default and needs `DIVVY_ENABLED=true` on the server for live data. For a transit-only release, build with `VITE_DIVVY_ENABLED=false` and leave the server flag off. Address search requires both `GEOCODIO_API_KEY` and a positive `GEOCODIO_DAILY_BUDGET`. |
| Map | Supply the origin-restricted public `VITE_PROTOMAPS_API_KEY` at build time, or use `VITE_MAP_STYLE_URL` plus the style's HTTPS origins in the runtime `MAP_ORIGINS` allowlist. Stop names, times and routes remain available without tiles. |
| Ingress | Keep one replica and use HTTPS. Set `TRUST_RAILWAY_EDGE=true` only with Railway as the exclusive trusted ingress. The global request budget applies independently of client identity. |
| Acceptance | Check `/health/ready` for HTTP readiness, then check operator coverage and sources in `/api/v1/capabilities` and request a real board. A ready HTTP server can still be downloading its first timetable. |

For local container testing, build with `docker build -t chicago-display .` and run `docker run --rm -p 127.0.0.1:8080:8080 -v chicago-display-data:/data chicago-display`. The first cold start fetches public timetables. A live Railway deployment and a prolonged kiosk soak are separate release checks. [Railway volumes](https://docs.railway.com/volumes)

## Display subscriptions

The [delivery protocol](../docs/board-delivery.md) covers single-board WebSockets, incremental HTTP fallback, local stop search and cacheable tiles. See [operator monitoring](../docs/privacy-and-analytics.md#operating-the-board) for incident codes and optional daily output. Preserve the original Host and Origin through the WebSocket proxy. Use HTTPS on public domains. For a dedicated proxy such as Cloudflare Tunnel, use the [private hosting settings](../docs/private-hosting.md) instead of Railway edge trust. The public catalog also supports on-device stop discovery. The original query endpoint remains available for older clients.

## What works

- `GET /api/v1/capabilities`: connection state, limits and attribution.
- `GET /api/v1/catalog`: 10,760 bus stops, 144 CTA rail stations and 148 Metra station locations within the supported Chicago region, imported September 14, 2026. Enabling Divvy adds current station metadata after its first successful fetch.
- `GET /catalog/<version>/places.json`: the current catalog only. Old versions return 404 so clients refresh capabilities rather than silently substitute identifiers.
- `POST /api/v1/board/query`: up to 12 cards, including up to three Divvy vehicle rules, each returning at most five results. Rules require a Chicago-area origin and 100–2,000 m radius. Transit event filters use full CTA rail names, e.g. `Brown` and `Purple`.
- `POST /api/v1/geocode`: `{ "query": "222 W Merchandise Mart Plaza, Chicago" }`; optional Geocodio, five bounded Chicago-area results. Manual map/location setup remains available without it.
- `/health/live` and `/health/ready`: process and embedded-catalog readiness, independent of optional upstream outages.

The first CTA board query wakes the systemwide Trip Updates collector. A map can add `"include_positions": true` to wake the independent CTA Vehicle Positions collector. The optional `transit_positions` response includes fresh observations for selected routes within 3.2 km of a matching pinned stop, up to 96 per board. No origin is needed for CTA positions. If positions are unavailable, the board still returns its cards.

All boards share these snapshots. Each collector pauses after five minutes without demand. Both feeds count toward the same rolling 24-hour ceiling, including retries and restarts. The default 2,880 attempts allow Trip Updates every 30 seconds on their own or each feed every 60 seconds together. Neither feed runs more often than every 30 seconds. Set the budget to match the issued key.

Divvy metadata is fetched at startup when opted in. Dynamic station and free-vehicle feeds are fetched only during recent Divvy demand. Discovery and each child's TTL are respected (at least 60 seconds). Each free-vehicle snapshot replaces its predecessor. For each listed dock the server keeps the most recent station inventory in memory through partial or delayed reports. Reserved, disabled, docked and unclassified individual vehicles are excluded. Type IDs are resolved from `vehicle_types`; classic, electric and scooter counts retain explicit zero versus unknown. Virtual stations do not advertise physical docks.

Realtime transit and station observations become stale after 90 seconds and expire after 180 seconds, using the older of record and envelope timestamps. Individual vehicles are selectable only for 90 seconds and positions are removed from memory by the 120-second expiry policy and a one-second background cleanup tick. Provider failures retain observations within these limits and return partial boards. Expired predictions lose their events. Dock cards keep the last reported counts and original timestamp even when the card state becomes unavailable. Clients label these counts as historical. Source clocks more than 30 seconds ahead are rejected. CTA GTFS Realtime timestamps use Unix seconds.

## Feed verification and limits

The CTA adapter uses explicit arrival and departure times and omits canceled trips, skipped stops, and stops marked as unavailable for pickup. It joins Trip Updates to the CTA timetable for platform-to-station mapping and platform-specific headsigns. Rail cards may wait for the first timetable import. [CTA GTFS Realtime feeds](https://transitdata.transitchicago.com/)

Public launch requirements are recorded in the [all-provider launch review](../docs/mobility-compliance-review.md).

The [Divvy 2.3 discovery feed](https://gbfs.divvybikes.com/gbfs/2.3/gbfs.json), `system_information`, `vehicle_types`, `station_information`, `station_status` and `free_bike_status` were retrieved and inspected September 14, 2026. Observed types included human-powered bicycles, electric-assist bicycles and electric scooters. The metadata identifies `lyft_chi` / America/Chicago and currently omits `license_url`. The [Divvy system-data page](https://divvybikes.com/system-data) and [published data license](https://divvybikes.com/data-license-agreement) are the review references. Before public launch, establish the applicable live-feed/public-display license and required written permission for the Divvy name/marks. An enablement setting is not permission evidence; public launch remains blocked on this review. Lime and Spin are disabled; this is not complete scooter-operator coverage.

Metra stations come from its [official schedule archive](https://schedules.metrarail.com/gtfs/schedule.zip). The schedule importer supplies real published departures without realtime credentials. During the first schedule download, Metra shows a loading state. Metra realtime requires a separate adapter.

Keep Geocodio disabled for a public launch until account-use eligibility, privacy conditions and underlying-source attribution are resolved; see the launch review. [Geocodio's current API reference](https://www.geocod.io/docs/) specifies the v2 endpoint. Submitted address lookup is limited to one in-flight request and one submission every two seconds across the process. There is no persistent address cache or query logging. Add appropriate authenticated edge limits for a publicly exposed deployment; the process-wide limits are not user authentication.

## Route overlay

The [geometry batch and export instructions](../docs/route-geometry.md) cover all three static feeds, the twice-weekly change check, source validation, shapefile export and tile compilation. The running server only serves prebuilt tiles. An overlay update requires a rebuild.

## Catalog refresh

The bundled catalog uses actual source IDs; it is location metadata, not a timetable. The server does not download a large GTFS archive on request paths. Refresh deliberately outside the running service:

```sh
cargo run --manifest-path server/Cargo.toml --bin import-catalog -- server/data/catalog.json
cargo build --manifest-path server/Cargo.toml --release --bin near-and-next-server
```

The importer fetches City of Chicago [CTA bus stops (`qs84-j7wh`)](https://data.cityofchicago.org/d/qs84-j7wh), [CTA rail stops (`8pix-ypme`)](https://data.cityofchicago.org/d/8pix-ypme), and the official Metra ZIP. It trims GTFS headers, bounds compressed/uncompressed sizes, checks minimum coverage and duplicate IDs, filters to 41.60–42.10 latitude / -88.00–-87.45 longitude, and atomically replaces the output only after validation. Rebuild/restart to activate the embedded catalog. The location catalog still refreshes manually; timetable schedules refresh automatically as described below. Changing place metadata changes Divvy's catalog hash; client selections never automatically retarget.

Source code is MIT; provider data is governed by the providers' terms. CTA data attribution: “Data provided by Chicago Transit Authority.” This app is not affiliated with or endorsed by CTA, Metra or Divvy. Do not redistribute the bundled location data as a separately licensed standalone feed.

## Published schedules in Live mode

The server reads the current per-operator SQLite editions from `DATA_DIR` (local default `server/data/runtime`). When the active file cannot be opened it tries the previous edition. A single background task checks each public feed when its daily validation is due, using HTTP validators and content hashes. It retries a failed operator after 15 minutes. Board requests never download or import a timetable.

The server streams the ZIP to disk and passes local filenames to a child with an empty inherited environment. The child bounds CSV record, table and time budgets and builds indexes in a private directory. The parent opens the finished database read-only and checks service coverage, place count and minimum departures. Only the validated type can publish it. Atomic same-volume replacement keeps old readers on their edition. A CTA edition change invalidates its live join. Failed candidates leave the serving edition available through its real validity date.

For a manual install with the server stopped, use official local archives.

```sh
cargo run --release --manifest-path server/Cargo.toml --bin import-schedules -- server/data/runtime cta /path/cta.zip
cargo run --release --manifest-path server/Cargo.toml --bin import-schedules -- server/data/runtime metra /path/metra.zip
```

**Upgrading a JSON-cache installation.** Seed the SQLite files alongside the old artifact or allow one cold import before sending traffic. Keep the old binary and JSON file until the new board returns covered departures for both operators. The previous release can then be restored with its original `SCHEDULE_PATH`. SQLite timetable files and `usage.sqlite` are private runtime files. The latter stores provider names and attempt times to enforce rolling daily budgets over restarts.

With a CTA GTFS Realtime key, bus and rail cards show live predictions. An empty live card can report whether the current timetable has departures within the next three hours. Published CTA departure times are displayed when the key is absent.

Queries use a three-hour departure window, with the existing per-route/destination limits and 100-event cap. Saved place IDs stay unchanged. CTA platform stops map to parent stations; routes enrich catalog selections. Stops without a validated mapping report unavailable. Calendars include weekday rules and additions/removals; previous service days and times through 71:59:59 use GTFS noon-minus-twelve-hours semantics in America/Chicago. Drop-off-only and conditional pickups are omitted. Exact frequency service (`exact_times=1`) is expanded; non-exact frequency service and missing stop times are omitted with card notices. No interpolated or invented departure times are shown.

Provider metadata adds `realtime_configured`, `active_source` and optional `schedule`; schedule cards also include `schedule`. It contains import/version information, calendar bounds and `valid_until` including actual overnight service. Events use `scheduled_at`, `time_basis: schedule`, `expected_at: null` and never `approaching`. A returned schedule window becomes stale after five minutes and expires after thirty minutes (bounded by feed validity); this is independent of when the GTFS file was downloaded. Refreshes do not extend the feed's coverage. No departures in the query window produces an explicitly scheduled empty state, not a claim that service is canceled.

## Safety and operations

Realtime upstream HTTP uses one reusable client with HTTPS host allowlists, a five-second connect timeout, 12-second total deadline, bounded response bodies, and no redirects. Discovery URLs are additionally limited to Chicago GBFS paths. Errors never expose upstream URLs, keys or response bodies. 429/HTTP `Retry-After` and exponential backoff slow shared collectors. Request bodies are bounded to 16 KiB. Board responses use `Cache-Control: no-store`; no board configurations, addresses or individual-vehicle history are written to disk. Startup and refresh logs contain the bind address and public schedule status, never credentials or provider payloads. Handle deployment access logs with the same privacy policy.

Run behind HTTPS for production, configure edge request limits, and run a single service instance. SIGINT/SIGTERM stop accepting requests gracefully. Readiness does not mean all upstream providers are connected. This MVP has not had a multi-day kiosk soak or a 1,000-display load qualification.

```sh
cargo fmt --manifest-path server/Cargo.toml --check
cargo clippy --manifest-path server/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path server/Cargo.toml
```

The tests use synthetic provider-shaped fixtures, never production vehicle-location archives, and make no provider network calls. They exercise DST/midnight conversion, source age and expiry, schedule/fault/delay flags, mixed/unknown station counts, vehicle eligibility, full-snapshot replacement, partial outages, bounded shared demand, nearest ranking, API bounds and secret-safe failures. Schedule tests additionally cover calendar exceptions, previous-day service, GTFS DST semantics, platform joins, pickup restrictions, frequency handling, missing times, coverage expiry, realtime precedence, first-run loading, hot replacement, corrupt-cache recovery, and retention after download/validation/write failures. A binary fixture exercises canceled trips, skipped and no-data calls, drop-off restrictions and delay-only predictions.
