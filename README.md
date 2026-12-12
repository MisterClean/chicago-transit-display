# Chicago transit display

A browser-based departure board for a Chicago lobby, kitchen, or spare screen. Pin the stops you actually use and see them together in Chicago time. The River North board, for example, shows Brown Line trains at Merchandise Mart, the 65 bus at Grand & Franklin, and Metra departures from Union Station. No account is required.

[Use a display](#use-a-display) · [Run locally](#run-locally) · [How updates work](#how-updates-work) · [Develop and test](#develop-and-test) · [Host on Railway](#host-on-railway)

![River North departure board with Brown and Blue Line trains, route 65 buses, and scheduled BNSF departures to Aurora.](docs/board.png)

*Demo board with the map switched off. The times in this preview are illustrative.*

## Use a display

Open the board URL supplied by your host, or follow the local setup below. A new display opens in **Live** mode. Select **Demo** at the bottom of the screen to try the controls with sample arrivals.

Switch views with the buttons along the bottom. All three use the same pinned stops. The selected view is saved with the display settings.

- [**Board**](docs/board.png) lines up the next and following departures by destination. The next time is highlighted.
- [**Panels**](docs/panels.png) groups directions under a color-coded sign for each stop.
- [**Timeline**](docs/timeline.png) plots arrivals on a shared time scale. The first dot marks the next departure. The window expands when all departures are more than 30 minutes away.

Select **Map** to show the neighborhood alongside any view. Square signs mark bus stops, train stations and Divvy docks. Select a sign for departures or dock availability. Colored stripes on a multi-line train station icon show its selected lines.

Round markers show recent CTA bus and train positions on selected routes. Tap one to check its distance and when CTA reported it. The map gives nearby vehicles priority and removes positions after 90 seconds. Zoom in to separate crowded markers. Each CTA layer button toggles its routes and live vehicles together. Mint bicycle icons and orange scooter icons show undocked Divvy rides. Tap one for its distance and direction from the board.

1. **Place the screen.** Open **Customize → Location**. Set the pin at the entrance people will leave from, use your device location, or enter coordinates. Review the suggested nearby stops or choose **Keep my pinned stops**, then select **Apply location**.
2. **Choose what appears.** Under **Connections → Find nearby**, search by stop, station, or route. Use **Pinned & order** to rearrange cards, filter by route or destination, and choose one to five departures per direction. A board holds up to 12 cards.
3. **Make it readable.** Under **Display**, choose a theme, text size, clock format, distance units, orientation, and whether to show the map. Distances default to feet and miles. Choose **Metric** for meters and kilometers. Close settings and select the fullscreen icon for **Display mode**. The controls hide after a few seconds. Tap, move the pointer or press a key to bring them back. Extra pages rotate every 25 seconds unless reduced motion is enabled. For a wall-mounted screen, check the device's sleep settings as well.
4. **Move it to another screen.** Settings save in this browser. In **Save & share**, choose **Copy display link** to open an independent copy on another device. The link contains the pin coordinates and selected stops. A JSON export also includes your local display label and can restore the board after browser storage is cleared.

### Read the times

| What you see | What it means |
| --- | --- |
| **Live predictions** | CTA supplied a bus or train prediction for that stop. The countdown advances on the screen between updates. An empty live card means CTA has no matching prediction to show. Service may still be running. |
| **Scheduled** | The time comes from the published timetable. Metra uses scheduled times. CTA uses them when the host has left realtime unconfigured. Scheduled times do not account for delays or cancellations. |
| **Stale data** or **Unavailable** | Check the age of the observation. CTA predictions are marked stale by 90 seconds and disappear at 180 seconds. A feed error can mark them stale sooner. |
| **Demo data** | Sample times let you preview a layout. Switch back to **Live** before using it for a trip. |

If an expected source is missing, open **Customize → Connections → Provider connections** to see its status and timetable coverage. An interruption to a configured CTA live feed never switches its cards to scheduled departures.

The production site can reopen its previously cached interface offline. Live responses and map tiles stay outside the offline cache. If bike sharing is enabled, station cards distinguish an observed zero from a missing count, and nearby searches show eligible e-bikes or scooters while their positions are fresh.

### Find a Divvy ride

On hosts with Divvy enabled, open **Customize → Connections → Divvy**. Pin a station to see its name, distance, available rentals, and free docks. Add an **E-bike search** or **Scooter search** for undocked rides. Each search follows the board pin and has its own radius and result limit. New boards on these hosts include both searches. Older boards keep their existing pins and searches.

The first pinned station and up to two searches stay visible while transit pages rotate. Additional stations and searches appear in the regular rotation. The info pane lists undocked rides by distance, with a compass arrow pointing from the board to each ride. Distances are straight-line estimates. With the map off, street names refer to nearby catalog landmarks and can be a block away. Both the dock card and the map details show the latest counts for pedal bikes, e-bikes, scooters and free docks. A dash means no count was reported. Older readings show **Last known** with the age of the report. Individual rides disappear as soon as their availability goes stale.

## Run locally

Run these commands from the repository root. **Docker is the shortest path to a working board with real timetables.** For frontend or backend changes, use the development servers below.

### Run the complete site with Docker

```sh
docker build -t chicago-display .
docker run --rm -p 127.0.0.1:8080:8080 -v chicago-display-data:/data chicago-display
```

Open [the local board on port 8080](http://127.0.0.1:8080). On first start, the server downloads public CTA and Metra timetables. Cards can show a loading message during import. A failed timetable check retries after 15 minutes. The named volume keeps the timetables across restarts. You can read scheduled departures without any API keys. The basemap and live CTA predictions have separate setup options below.

### Run the development servers

Use Node.js 24 (the version used in CI) and Rust 1.94 or newer. In one terminal, start the frontend.

```sh
npm ci
npm run dev
```

Open [the development site on port 5173](http://127.0.0.1:5173). For a frontend-only preview, choose **Demo**. For **Live**, open a second terminal at the repository root and run the Rust API.

```sh
npm run dev:server
```

Vite forwards `/api`, `/catalog`, and `/health` to the server on port 3001. To check startup, open [HTTP readiness](http://127.0.0.1:3001/health/ready), then [provider capabilities](http://127.0.0.1:3001/api/v1/capabilities) to see which sources and timetable dates are available.

### Connect optional services

For local development, put backend settings in `server/.env` and browser settings in `.env.local`. Restart the affected dev server after a change. In Docker, pass browser settings as build arguments and backend settings as runtime environment variables. Every `VITE_*` value is public.

| Feature | Setup |
| --- | --- |
| CTA live bus and rail | One server-side `CTA_GTFS_RT_API_KEY` enables both modes. Set `CTA_DAILY_BUDGET` to the allowance available to this service. |
| Neighborhood basemap | Use an origin-restricted public `VITE_PROTOMAPS_API_KEY`, or set `VITE_MAP_STYLE_URL` to a compatible MapLibre style. For a custom production map, list its required HTTPS origins in `MAP_ORIGINS` on the server. |
| Divvy stations and nearby vehicles | Enable `DIVVY_ENABLED=true` on the server and `VITE_DIVVY_ENABLED=true` for the production build once live-data and name permissions are confirmed. The development UI exposes shared mobility by default. |
| Address search | Set a server-side `GEOCODIO_API_KEY` and a positive `GEOCODIO_DAILY_BUDGET`. Only a submitted search sends the address to the geocoder. |

Fixed-stop board requests send the selected stops and filters. Searching the local directory in settings or requesting nearby vehicles sends the pin coordinates in a request body or a WebSocket message. The basemap provider receives requests for the area in view. Keep provider secrets out of browser variables, shared links, and Git. [Browser settings example](.env.example) · [Server settings example](server/.env.example)

## How updates work

One Rust/Axum service serves the built React site and its API. All displays share CTA Trip Updates. Maps with CTA stops also request Vehicle Positions. The two feeds share the same rolling request allowance. With the default 2,880 attempts per day, each active feed can refresh once a minute when both are in use.

```mermaid
flowchart TB
    cta["CTA Trip Updates and Vehicle Positions"] -->|"Shared collectors"| live["Recent predictions and positions in memory"]
    feeds["CTA and Metra timetable archives"] -->|"Import and validate"| db[("SQLite timetables")]
    live --> api["Rust board API"]
    db --> api
    screen["Browser display"] -->|"Subscribe to stops and filters"| api
    api -->|"Snapshot and changed sections"| screen
```

A visible board opens one same-origin WebSocket. Rust sends an initial board and updates only the sections that changed. The browser counts down locally and checks observation expiry even if the connection fails. A hidden or offline tab releases its subscription. On return it requests a fresh snapshot. Networks that block WebSockets use compressed HTTP updates with revision checks.

GTFS archives and timetable databases stay on the server. The display receives its pinned stops, including those outside the map. Settings search nearby places on demand. The map requests versioned vector tiles for the current viewport. The service worker keeps the offline shell separate from live data and route tiles. See [delivery and transport security](docs/board-delivery.md) for wire formats, fallback behavior and deployment checks.

The server checks each operator's timetable daily. A separate importer builds a candidate SQLite edition. After validation, the server switches editions atomically, so existing readers can finish and a failed import leaves the last usable edition available. The stop catalog and route shapes are versioned separately from the timetable. [Backend architecture and measured results](docs/railway-backend-spec.md)

## Develop and test

| If you are changing… | Start here |
| --- | --- |
| Display, settings, or map | [React components](src/components/), [app layout](src/App.tsx), [browser subscriptions](src/lib/useBoard.ts) |
| A board request or response | [API contract](docs/implementation-contract.md), [Rust routes](server/src/api.rs), [browser schema validation](src/lib/schema.ts) |
| Predictions or published departures | [CTA realtime adapter](server/src/gtfs_realtime.rs), [timetable queries](server/src/schedule.rs), [import and publication](server/src/schedule/) |
| Stop locations or map lines | [Catalog refresh instructions](server/README.md#catalog-refresh), [route-shape importer](server/src/bin/import-routes.rs). Run `cargo run --manifest-path server/Cargo.toml --bin import-routes` to rebuild the bundled route geometry. |

Run the frontend build and unit tests, the Rust checks, and the structural lint rules used in CI.

```sh
npm run check
cargo fmt --manifest-path server/Cargo.toml --check
cargo clippy --locked --manifest-path server/Cargo.toml --all-targets -- -D warnings
cargo test --locked --manifest-path server/Cargo.toml
npx --yes --package=@ast-grep/cli@0.51.0 ast-grep scan
```

For browser changes, run `npx playwright install chromium`, then `npm run test:e2e` and `npm run test:offline`. The offline test uses the production build created by `npm run check`. [Test guide](tests/README.md) · [Contributing](CONTRIBUTING.md) · [Security reporting](SECURITY.md)

## Host on Railway

For an origin with no public ports, follow the [private hosting guide](docs/private-hosting.md). For a fleet of 1,000 always-on screens, see the [hosting cost comparison](docs/hosting-costs.md).

Deploy the root Dockerfile as **one always-on display service with a persistent volume mounted at `/data`**. Apply the [service settings](server/README.md#railway-setup) in the host. The server binds Railway's injected `PORT`. Store provider keys in runtime variables. The volume holds timetable editions and rolling request budgets. Board settings stay in each browser.

Before directing riders to a new instance, check `/health/ready`, inspect each operator's coverage in `/api/v1/capabilities`, and open a board with a real stop. HTTP readiness can succeed while the first timetable is importing. The image has been tested locally on Linux, including restart with a populated volume. Public-provider permissions and Railway acceptance checks remain open. [Railway setup and JSON-cache migration](server/README.md) · [Provider launch review](docs/mobility-compliance-review.md)

## License and data notices

Source code is licensed under MIT. Transit data, map tiles, fonts, and dependencies retain their respective licenses. Data provided by Chicago Transit Authority. This independent app is not made or endorsed by CTA or sponsored or operated by Metra. [Source license](LICENSE) · [Data and map sources](docs/data-sources.md) · [Application notices](public/data-notices.html)

## City of Chicago data notice

This site provides applications using data that has been modified for use from its original source, www.cityofchicago.org, the official website of the City of Chicago. The City of Chicago makes no claims as to the content, accuracy, timeliness, or completeness of any of the data provided at this site. The data provided at this site is subject to change at any time. It is understood that the data provided at this site is being used at one’s own risk.

[City of Chicago data terms](https://www.chicago.gov/city/en/narr/foia/data_disclaimer.html). The [app notice](public/data-notices.html) must accompany application access/download surfaces.
