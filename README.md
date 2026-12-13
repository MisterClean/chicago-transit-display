# Chicago transit display

A self-hosted departure board for CTA buses, ‘L’ trains, and Metra. Pin the stops you use and put the board on a tablet or lobby TV. See what’s coming next and how long you’ll wait if you miss it.

[Quick start](#quick-start) · [Set up a screen](#set-up-a-screen) · [Read the board](#read-the-board) · [Live data and maps](#live-data-and-maps) · [How it works](#how-it-works) · [Development](#development) · [Hosting](#hosting)

![River North in Timeline view. Brown and Blue Line trains, the 65 bus, and a scheduled BNSF train share a time axis.](docs/timeline.png)

*River North in Timeline view. The next two Kimball trains are 3 and 11 minutes away. The gap between the dots shows the extra wait if you miss the first one. All screenshots use Demo data.*

## Quick start

**Docker runs the full site without API keys.** The image build downloads CTA, Metra and suburban bus routes. On first start, the server downloads public CTA and Metra timetables. [Live CTA predictions and the map](#live-data-and-maps) are optional.

```sh
git clone https://github.com/MisterClean/chicago-transit-display.git
cd chicago-transit-display
docker build -t chicago-display .
docker run --rm -p 127.0.0.1:8080:8080 \
  -v chicago-display-data:/data chicago-display
```

Open [127.0.0.1:8080](http://127.0.0.1:8080) in a browser. A new board starts in **Live** mode with River North stops. You can search for stops while the timetables import. Once they’re ready, look for **Scheduled** beside each destination. The Docker volume keeps the timetables between runs.

**For a frontend-only preview**, run `npm ci` and `npm run dev` from the repository root with Node.js 22.12+. Open [127.0.0.1:5173](http://127.0.0.1:5173) and switch **Live** to **Demo** in the bottom bar. The initial connection warning is expected without the [Rust server](#development). Demo uses sample arrivals and a small River North stop list. Toggle **Map** off if you see **Map unavailable**.

## Set up a screen

Build a board for Belmont station and the 77 bus in **Live** mode. You can follow along without a map key or location permission.

1. Open **Customize → Location → Enter coordinates**. Set latitude to `41.93975` and longitude to `-87.65338`.
2. Under **Replace with nearby stops**, keep Belmont station and both directions of the 77. Uncheck the other suggestions and select **Apply location**.
3. In **Connections → Pinned & order**, set Belmont’s **Route** to **Brown** and **Per direction** to **2**. Leave **Destination** blank for both Kimball and Loop trains, or enter a full destination name to keep just that direction.
4. Select **Done**. With service in both directions, those three pins give you four rows. To add more, search by stop or route in **Connections → Find nearby**. Choose **Chicago region** in the **Within** menu for distant stations.

For your own board, drop a pin at the entrance, choose **Use my location**, or enter coordinates. Distances are straight-line estimates from this point. **Keep my pinned stops** recalculates distances when you move the pin. A board holds up to 12 cards with one to five times per route and destination.

### Choose a view

The bottom bar switches views while keeping your pins. **Timeline** shows gaps on a shared 30-minute scale. It expands when every departure on the page is more than 30 minutes away.

| Board | Panels |
| --- | --- |
| [![Board view with a row per destination and columns for Next and Then.](docs/board.png)](docs/board.png) | [![Panels view with four color-coded station signs and both directions grouped under each train station.](docs/panels.png)](docs/panels.png) |
| Scan **Next** and **Then** for each destination. | Group every destination under its stop. |

With a [basemap configured](#live-data-and-maps), select **Map** alongside any view. Tap a square stop sign for departures or a round CTA vehicle marker for its distance and report age. **Fit all stops** includes pins from every page.

On hosts with **Divvy** enabled, use **Connections → Divvy** to pin a dock or search for nearby e-bikes and scooters. The first dock and up to two searches stay visible while transit pages rotate. A dash means the count is unknown. Zero means none were available. **Last known** marks an older report.

### Put it on the wall

Choose a theme, text size, and orientation under **Customize → Display**. Close settings and select the fullscreen icon for **Display mode**. Pages rotate every 25 seconds unless reduced motion is on. Tap to bring back the controls, select **Pause rotation** to hold a page, or press **Esc** to exit. Check the device’s sleep settings for unattended use.

Settings save in this browser. To move a board, open **Customize → Save & share**.

- **Copy display link** includes coordinates, stops, preferences, and data mode. It omits your label and opens an independent copy on any device that can reach the same host. Later edits don’t sync.
- **Export settings** saves a JSON backup including your label. Importing replaces the current settings. Use this to move between local installations, since a `127.0.0.1` link always points to the device opening it.

## Read the board

All times use Chicago local time. In **Live** mode, each operator can use a different source. Check **Customize → Connections → Provider connections** for status and schedule dates.

| On the screen | What it means |
| --- | --- |
| **Scheduled** | Metra always uses published times. CTA uses them when no realtime key is set. These times exclude live delays and cancellations. |
| **3 min** | In Live mode, CTA supplied a prediction. The browser counts down between updates. |
| **No live predictions** | CTA has no matching prediction. Service may still be running. A realtime outage never switches CTA cards to scheduled times. |
| **No scheduled departures** | No timetable entry matches the stop and filters in the next three hours. Try clearing the destination filter. |
| **Stale data** | A refresh failed or the reading is old. CTA predictions go stale by 90 seconds and expire at 180 seconds. Vehicle markers disappear at 90 seconds. |

## Live data and maps

All four integrations are optional. **Every `VITE_*` value is public.** Keep CTA and Geocodio keys on the server.

| Feature | Configuration |
| --- | --- |
| [CTA GTFS Realtime](https://transitdata.transitchicago.com/) | One server key, `CTA_GTFS_RT_API_KEY`, covers bus and rail predictions and positions. Set `CTA_DAILY_BUDGET` to this service’s share of your allowance. |
| Street map | Build with an origin-restricted public `VITE_PROTOMAPS_API_KEY` or a MapLibre style URL in `VITE_MAP_STYLE_URL`. For a custom style, set the server’s `MAP_ORIGINS` to the space-separated HTTPS origins for the style, tiles, sprites, and fonts. |
| Divvy | Set `VITE_DIVVY_ENABLED=true` in the browser build and `DIVVY_ENABLED=true` on the server. |
| Address search | Set `GEOCODIO_API_KEY` and a positive `GEOCODIO_DAILY_BUDGET` on the server. The budget defaults to zero. |

For local development, put [browser settings](.env.example) in `.env.local` and [server settings](server/.env.example) in `server/.env`. Restart the affected process after editing.

For Docker, use `--build-arg` for browser settings and `-e` for server settings. This example reads the three named values from your shell environment. Stop the first container before reusing port 8080.

```sh
docker build --build-arg VITE_PROTOMAPS_API_KEY -t chicago-display .
docker run --rm -p 127.0.0.1:8080:8080 \
  -e CTA_GTFS_RT_API_KEY -e CTA_DAILY_BUDGET \
  -v chicago-display-data:/data chicago-display
```

Leave `BIND_ADDR` unset in Docker so the container listens on its published port. To return CTA to scheduled service, remove the key and restart the server. A zero budget pauses realtime requests but leaves the board in prediction mode.

### Location privacy

A fixed-stop subscription sends stop IDs and filters without the pin. Nearby stop searches and ride requests send coordinates to the board server. The map provider sees the area in view and your IP address. Geocodio receives only addresses you submit. Anyone with a display link or export can read its coordinates.

## How it works

One [Rust/Axum service](server/src/api.rs) hosts the [React app](src/App.tsx) and its API. Each browser saves its own settings without an account. All displays share the same provider feeds.

1. The editor [searches the catalog](server/src/nearby.rs) by distance. The board loads only pinned places. MapLibre requests visible route tiles that [the Rust build](server/build.rs) generates from smoothed GTFS shapes during the Docker build.
2. The [board service](server/src/service.rs) applies each pin’s filters to [SQLite timetables](server/src/schedule.rs) or [CTA predictions](server/src/gtfs_realtime.rs). One feed can fail while the other cards keep updating.
3. A visible Live tab [subscribes](src/lib/useBoard.ts) over one same-origin WebSocket. It receives a compressed snapshot, then only changed sections. Hidden tabs disconnect and start fresh on return. If streaming fails, the browser [switches to incremental HTTP updates](docs/board-delivery.md).
4. The browser counts down from the server’s clock and removes expired readings even during a disconnect. The production [service worker](scripts/build-sw.mjs) can reopen the interface offline. Live responses and map tiles stay out of that cache.

### How often does the data change?

The server checks **CTA and Metra timetables** daily. When a GTFS archive changes, a [separate importer](server/src/schedule/refresh.rs) builds a new SQLite database. The server validates it before switching over. Failed imports retry after 15 minutes. The last good edition remains usable through its coverage dates. Maintainers refresh [stop locations](server/README.md#catalog-refresh) separately. A [twice-weekly geometry check](docs/route-geometry.md) flags changes to CTA, Metra and suburban bus paths. A fresh image build updates the overlay. The suburban bus layer provides map context only.

With **CTA realtime** enabled, CTA pins activate Trip Updates. Showing the map also requests Vehicle Positions. Each collector pauses after five idle minutes. Both share a rolling 24-hour budget that survives restarts. The default 2,880 attempts allow a 30-second interval for predictions alone or 60 seconds per feed with both active.

## Development

Use **Node.js 22.12+** (CI uses 24) and **Rust 1.94+**. From the repository root, run `npm ci` once. Start each process in its own terminal.

| Command | Local service |
| --- | --- |
| `npm run dev:server` | The Rust API listens on [port 3001](http://127.0.0.1:3001/health/ready). Timetables and request budgets live in `server/data/runtime` by default. |
| `npm run dev` | Vite serves the board on [port 5173](http://127.0.0.1:5173) and proxies `/api`, `/catalog`, and `/health` to the API. Override the target with `API_PROXY_TARGET`. |

Development shows Divvy controls by default even when the server integration is off. For the transit-only layout that ships in Docker, set `VITE_DIVVY_ENABLED=false` in `.env.local` before starting Vite in a fresh browser profile.

### Query one stop

This request reproduces the Belmont train card from the [setup walkthrough](#set-up-a-screen). Use port `8080` for Docker or `3001` for the development API.

```sh
curl -fsS http://127.0.0.1:8080/api/v1/board/query \
  -H 'Content-Type: application/json' \
  -d '{
    "selections": [
      {"id":"belmont","place_id":"cta:rail_station:41320","route":"Brown","limit":2}
    ],
    "vehicle_rules": []
  }'
```

Inspect `cards[0].state` and `cards[0].events`. The limit applies **per destination**, so this one pin can return two Kimball trains and two Loop trains. Check `time_basis` to choose between `scheduled_at` and `expected_at`.

### Run checks

```sh
npm run check
npx --yes --package=@ast-grep/cli@0.51.0 ast-grep scan
cargo fmt --manifest-path server/Cargo.toml --check
cargo clippy --locked --manifest-path server/Cargo.toml --all-targets -- -D warnings
cargo test --locked --manifest-path server/Cargo.toml
npx playwright install chromium
npm run test:e2e
npm run test:offline
```

`npm run check` builds the production assets used by the offline test and runs the frontend unit tests. With the development API running, `node tests/api-smoke.mjs` checks real responses against the [frontend schemas](src/lib/schema.ts).

[Test guide](tests/README.md) · [CI workflow](.github/workflows/ci.yml) · [Contributing](CONTRIBUTING.md) · [Report a vulnerability](SECURITY.md)

## Hosting

Run **one always-on instance** of the [Docker image](Dockerfile) with a persistent volume at `/data`. Serve the site, API, and WebSocket on one HTTPS hostname. Preserve the original `Host`, `Origin`, and WebSocket upgrade headers. The app has no sign-in. To limit access to a household or fleet, put authentication in front of the whole site.

- [Railway setup](server/README.md#railway-setup) covers volume sizing, health checks, and deployment settings.
- [Private hosting](docs/private-hosting.md) covers a dedicated reverse proxy or Cloudflare Tunnel with no public origin port. With the proxy configured, omitting `PUBLIC_ORIGIN` leaves only health checks available.
- [Hosting costs and capacity](docs/hosting-costs.md) explains the assumptions behind larger deployments.

Before putting a screen into service, check `/health/ready` for the server and stop catalog, then `/api/v1/capabilities` for each operator’s `active_source` and schedule coverage. Open a real stop and verify its departures. Readiness can succeed during the first timetable import.

**Public launch review is still open.** Check the [provider review](docs/mobility-compliance-review.md) before publishing. Keep Divvy and Geocodio off for public use until their data, branding, and account permissions are resolved.

## License and data notices

The source code uses the [MIT license](LICENSE). Transit data, maps, fonts, and dependencies retain their own terms. See [data sources and credits](docs/data-sources.md) and include the [application notices](public/data-notices.html) wherever people access or download the app.

Data provided by Chicago Transit Authority. This app is not made or endorsed by CTA. It is not sponsored or operated by Metra.

### City of Chicago data notice

This site provides applications using data that has been modified for use from its original source, www.cityofchicago.org, the official website of the City of Chicago. The City of Chicago makes no claims as to the content, accuracy, timeliness, or completeness of any of the data provided at this site. The data provided at this site is subject to change at any time. It is understood that the data provided at this site is being used at one’s own risk.

[City of Chicago Data Terms of Use](https://www.chicago.gov/city/en/narr/foia/data_disclaimer.html)
