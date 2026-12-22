# Chicago transit display

A self-hosted departure board for CTA buses, ‘L’ trains, and Metra. Pin the stops you use and put the board on a tablet or lobby TV. See what’s coming next and how long you’ll wait if you miss it.

[Quick start](#quick-start) · [Set up a screen](#set-up-a-screen) · [Read the board](#read-the-board) · [Live data and maps](#live-data-and-maps) · [How it works](#how-it-works) · [Development](#development) · [Hosting](#hosting)

![River North in Timeline view. Brown and Blue Line trains, the 65 bus, and a scheduled BNSF train share a time axis.](docs/timeline.png)

*River North in Timeline view. The next two Kimball trains are 3 and 11 minutes away. The gap between the dots shows the extra wait if you miss the first one. All screenshots use Demo data.*

## Quick start

**Docker runs the full site without API keys.** The image build downloads CTA, Metra and suburban bus routes for the built-in map. On first start, the server downloads public CTA and Metra timetables. [Live CTA predictions and a street map](#live-data-and-maps) are optional.

```sh
git clone https://github.com/MisterClean/chicago-transit-display.git
cd chicago-transit-display
docker build -t chicago-display .
docker run --rm -p 127.0.0.1:8080:8080 \
  -v chicago-display-data:/data chicago-display
```

Open [127.0.0.1:8080](http://127.0.0.1:8080) in a browser. On your first visit, search by stop name without a pin, or use **Load map**, GPS or coordinates to choose a pin. Check the nearby feeds and choose **Create display**. Nearby e-bike and scooter searches are optional. New boards start in **Live** mode. Saved boards open directly. Links and backups ask for review before replacing your board.

Once the timetables finish importing, look for **Scheduled** beside each destination. The Docker volume keeps the timetables between runs.

**For a frontend-only preview**, run `npm ci` and `npm run dev` from the repository root with Node.js 22.12+. Open [127.0.0.1:5173](http://127.0.0.1:5173) and choose **Try the River North demo** when the stop search fails without the [Rust server](#development). Choose **Create display** to view sample arrivals. On an existing board, switch **Live** to **Demo** in the bottom bar.

## Set up a screen

Build a board for Belmont station and the 77 bus in **Live** mode. You can follow along without a map key or location permission.

1. Select **Enter coordinates** on the welcome screen. Set latitude to `41.93975` and longitude to `-87.65338`, then select **Create display**. For an existing board, use **Customize → Location → Enter coordinates** and **Apply location**.
2. Open **Customize → Connections → Pinned & order**. Keep Belmont station and both directions of the 77. Remove any other connections you don’t want.
3. In the same list, set Belmont’s **Route** to **Brown** and **Per direction** to **2**. Leave **Destination** blank for both Kimball and Loop trains, or enter a full destination name to keep just that direction.
4. Select **Done**. With service in both directions, those three pins give you four rows. To add more, search by stop or route in **Connections → Find nearby**. Choose **Chicago region** in the **Within** menu for distant stations.

For your own board, drop a pin at the entrance, choose **Use my location**, or enter coordinates. Distances are straight-line estimates from this point. **Keep my pinned stops** recalculates distances when you move the pin. A board holds up to 12 cards with one to five times per route and destination.

### Choose a view

The bottom bar switches views while keeping your pins. **Timeline** shows gaps on a shared 30-minute scale. It expands when every departure on the page is more than 30 minutes away.

| Board | Panels |
| --- | --- |
| [![Board view with a row per destination and columns for Next and Then.](docs/board.png)](docs/board.png) | [![Panels view with four color-coded station signs and both directions grouped under each train station.](docs/panels.png)](docs/panels.png) |
| Scan **Next** and **Then** for each destination. | Group every destination under its stop. |

With a pin set, select **Map** alongside any view. Choose **Load map** to allow requests and **Remember on this device** for an unattended display. A [configured basemap](#live-data-and-maps) adds street detail to the route map. Tap a square stop sign for departures or a round CTA vehicle marker for its distance and report age. **Fit all stops** includes pins from every page.

On hosts with **Divvy** enabled, use **Connections → Divvy** to pin a dock or search for nearby e-bikes and scooters. The first dock and up to two searches stay visible while transit pages rotate. A dash means the count is unknown. Zero means none were available. **Last known** marks an older report.

### Choose a theme

Pick a theme under **Customize → Display**. Each has a **Light** and **Dark** appearance.

**Concourse** answers one question from across the room: do I go now, and which one?

[![Concourse theme. Six signs in a grid, each with a line, a destination and a very large number of minutes. Signs to leave for now are solid yellow. A row below shows a Divvy station, the nearest e-bike and the nearest scooter.](docs/concourse.png)](docs/concourse.png)

- Each direction is one sign, and the largest number is the next departure you can reach on foot.
- A sign turns **yellow** when it’s time to leave. Stale readings never turn yellow.
- Walking time is an estimate from your pin along Chicago’s street grid at 80 meters a minute. It leaves out stairs, signals and platforms. Without a pin, yellow means the train or bus is arriving.
- Stops more than 25 minutes away show departures without walking advice.
- **Divvy** gets a fixed row along the bottom. A station shows how many bikes are ready, then electric, pedal and free docks. E-bikes and scooters show the walk to the nearest one, then the next two. These signs never turn yellow, because bikes don’t depart.
- Concourse has its own layout, so the Board, Panels and Timeline buttons are hidden.

| Station | Rollsign |
| --- | --- |
| [![Station theme with line badges, thin rules and a station clock.](docs/board.png)](docs/board.png) | [![Rollsign theme. Each departure is a solid band of line color with a large destination, and minutes beside it.](docs/rollsign.png)](docs/rollsign.png) |
| Line badges and a station clock on a quiet grid. | Each row is the destination sign on the front of your train. CTA buses are charcoal here and blue on the map. |

To add another theme, list it in [`designs.ts`](src/lib/designs.ts). Restyle the shared views with a stylesheet like [`rollsign.css`](src/designs/rollsign.css), or give it its own component like [`Concourse.tsx`](src/components/Concourse.tsx).

### Put it on the wall

Choose an appearance, text size, and orientation under **Customize → Display**. Close settings and select the fullscreen icon for **Display mode**. Pages rotate every 25 seconds unless reduced motion is on. Tap to bring back the controls, select **Pause rotation** to hold a page, or press **Esc** to exit. Check the device’s sleep settings for unattended use.

### Share a board

**Copy the link in your address bar.** The link updates when you create a display or change its stops, order, routes, arrival limits, view, display preferences or Live/Demo mode. Each copy captures the board at that moment. Later edits stay independent.

You can edit the part after `#` directly. For example, this link shows the Brown and Red lines at Belmont and both directions of the 77 bus.

```text
/display#train=41320:Brown&train=41320:Red&bus=17379:77&bus=17380:77
```

- Use `train`, `bus`, `metra` or `divvy` with the station or stop ID. Reorder or remove entries to change the board. Use `stops=none` for an empty board.
- The route and arrival limit are optional. `train=41320` shows all lines, `train=41320:Brown:3` shows three Brown Line arrivals per direction and `train=41320::3` shows three per direction for all lines. The default limit is two.
- Append `&view=timeline` or `&view=panels` to switch views. Other options include `design=concourse`, `theme=dark`, `clock=24h`, `units=metric`, `alerts=off`, `scale=1.2`, `orientation=portrait` and `mode=demo`. The app leaves default values out of the URL.

The browser saves your full board in local storage. Reload your current link or open the site without a link to keep your label, typed destinations, pin, map settings and nearby ride searches. These details stay out of the address bar. Anyone with the link can read the stops and routes, which may reveal your area.

A new browser opens the shared board immediately with the map off. If a different board is already saved, choose **Use this display** to replace it or **Cancel** to go back. This also applies when you edit a setting by hand in the URL. To keep your pin, label, typed destinations and nearby ride searches, make changes in **Customize**.

Older v1 and v2 links, including links with a pin, always ask for review. Matching v3 links update to the readable format automatically.

Under **Customize → Share** you can also do the following.

- Select **Include my precise pin** and **Copy link with pin** to send a separate link with the pin and nearby ride settings. The recipient chooses whether to enable ride searches.
- Open **Back up or restore settings** to export or import a JSON file with your label, filters and any pin. Keep it private. Use a file between local installations, since a `127.0.0.1` link points to the device opening it.
- **Reset this device** clears the current address, saved board, mode and map permission. Copies in messages, bookmarks and browser history can still open.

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
| Divvy | The browser includes Divvy by default. Set `DIVVY_ENABLED=true` on the server to connect it. Set `VITE_DIVVY_ENABLED=false` at build time to omit Divvy entirely. |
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

Stop lookup and GPS previews use a public directory in the browser. Live boards send selected stops and filters. Only nearby ride searches require the pin on subscriptions and polls. Remove them under **Connections → Pinned & order** to stop. After you allow maps, tile hosts can infer the area in view, including while editing. Revoke access in **Customize → Display**. Address search is hidden unless the live server enables Geocodio.

Read the [privacy notice](public/privacy.html) and [monitoring and privacy audit](docs/privacy-and-analytics.md). The Rust process reports fixed service incident codes. Optional daily aggregate output defaults off. Before public hosting, add the operator’s direct contact details to the notice and verify hosting, backups and provider retention.

## How it works

One [Rust/Axum service](server/src/api.rs) hosts the [React app](src/App.tsx) and its API. Each browser saves its own settings without an account. All displays share the same provider feeds.

1. The editor [loads the public catalog](src/lib/useNearby.ts) for local filtering. The streaming board loads only pinned places. MapLibre requests visible route tiles that [the Rust build](server/build.rs) generates from smoothed GTFS shapes during the Docker build.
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

For a local route map, [generate the route tiles](docs/route-geometry.md#refresh) before starting the server. Docker handles this during the build.

New displays include the nearest suggested stops and stations without route or destination filters. When Divvy is connected, you can also opt into nearby e-bike and scooter searches. Existing boards keep their saved choices and theme.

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

**Public launch review is still open.** Check the [provider review](docs/mobility-compliance-review.md) before publishing. For public use, build with `VITE_DIVVY_ENABLED=false` and keep Divvy and Geocodio off on the server until their data, branding, and account permissions are resolved.

## License and data notices

The source code uses the [MIT license](LICENSE). Transit data, maps, fonts, and dependencies retain their own terms. See [data sources and credits](docs/data-sources.md) and include the [application notices](public/data-notices.html) wherever people access or download the app.

Data provided by Chicago Transit Authority. This app is not made or endorsed by CTA. It is not sponsored or operated by Metra.

### City of Chicago data notice

This site provides applications using data that has been modified for use from its original source, www.cityofchicago.org, the official website of the City of Chicago. The City of Chicago makes no claims as to the content, accuracy, timeliness, or completeness of any of the data provided at this site. The data provided at this site is subject to change at any time. It is understood that the data provided at this site is being used at one’s own risk.

[City of Chicago Data Terms of Use](https://www.chicago.gov/city/en/narr/foia/data_disclaimer.html)
