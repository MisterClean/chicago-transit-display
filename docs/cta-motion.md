# CTA map estimates between reports

**Live maps can estimate movement between reports.** In this replay, predicting along the route cut average distance error by 61% for buses and 55% for trains. A train held at a signal can still appear to move. The app marks estimates and keeps CTA's own departure times.

## Production

The Docker build runs [shapes.py](../scripts/cta-motion/shapes.py) against the same CTA schedule used for route tiles. It unpacks [the aggregate speed table](../server/data/cta-speeds.csv.gz) and runs the Rust model loader against both files. The build checks for active bus and rail trips with local speed profiles and for rail platform anchors. Only the two runtime files go into `/app/cta-motion`, outside the web root and persistent volume.

Set `CTA_MOTION_DIR=/app/cta-motion` on the Railway display service to enable predictions for live maps. Remove the variable and restart to return to reported locations. A successful health check alone does not confirm forecasts. Check the live map for dashed markers and an `estimate` on fresh vehicles in a positions frame.

The speed table aggregates CTA Vehicle Positions from [gtfsrt.io](https://gtfsrt.io/) for December 8–17, 2026 UTC. It includes groups with at least 12 samples and omits individual observations, timestamps and vehicle identifiers. To refresh it, rerun training and validation below, then run `gzip -n -9 -c .cache/motion/speeds.csv > server/data/cta-speeds.csv.gz`. Document any change to the training window. Keep raw archives and replay files local.

## Try it locally

With the generated files in `.cache/motion` and the usual CTA server key, run these commands from the repository root in separate terminals.

```sh
CTA_MOTION_DIR=.cache/motion npm run dev:server
npm run dev
```

For a new checkout, [prepare the model](#reproduce-the-experiment) first. On a Live board, pin Belmont station and the 77, then select **Map → Load map**. A dashed outline means an estimate. Tap it for the age of the actual report. Reduced motion keeps the reported points. Remove the environment variable and restart to turn forecasts off.

The existing Vehicle Positions collector loads two local files once, on a blocking worker. A load failure logs `cta_motion_model_unavailable` and leaves reported positions available. Only a visible, connected map uses the paths. Demo, offline and stale readings never produce motion. The server keeps no per-viewer history. [Delivery details](board-delivery.md#optional-estimated-paths) cover WebSocket and HTTP.

## What the replay measured

[gtfsrt.io](https://gtfsrt.io/) archives the [CTA Vehicle Positions feed](https://transitdata.transitchicago.com/). In the test sample the median bus timestamp was already 43 seconds behind the feed header. The rail median was zero, but identical rail coordinates often recur with new timestamps. [CTA describes its rail tracking](https://www.transitchicago.com/developers/ttdocs/) as based on track infrastructure. **The reference here is a later CTA report.** There is no independent GPS truth, especially for trains.

We fit 12,717,775 observation pairs from December 8–17, 2026 UTC. December 18 was used for tuning. A separate review of heading mismatches included a sample from the December 19–22 partitions at ten-minute boundaries. To keep those observations out of the final score, the December 19–22 evaluation uses the intervening five-minute offsets, once every ten minutes. These are distinct polling windows on the same network and dates. Static trip geometry comes from the December 23 download, which includes those service dates.

Each comparison starts with a fresh position from an archived fetch. We score only later observations for that vehicle, route, trip and service date, observed in the next 60 seconds and before the original 90-second cutoff. A later report can arrive after the minute ends. We allow up to three minutes for delivery and count repeated timestamps once per starting report. Trips without later matches cannot be scored. Some starts have several measurements, so the comparisons are correlated. The test includes fallback positions and calculates geographic error before the map offsets overlapping icons. It does not simulate network jitter or every second of movement.

| Mean distance error, metres | Bus · 479,223 comparisons | Rail · 99,200 comparisons |
| --- | ---: | ---: |
| Hold last report | 273.2 | 328.7 |
| Follow the same shape at 4.5 m/s bus or 7.5 m/s rail | 135.4 | 210.0 |
| Learn route, location, direction and rail horizon | 108.0 | 146.7 |
| Add Chicago time of day | 107.0 | 146.7 |
| Add service weekday | **106.6** | **146.7** |

Route geometry and local history provided most of the gain. A weekday adjustment was small for buses and negligible for trains. There was no CTA holiday in the sample. The holiday fallback remains unvalidated.

| Where the model helped or hurt | Bus · 124 routes | Rail · 8 lines |
| --- | ---: | ---: |
| Comparisons with a forecast | 87.6% | 83.6% |
| Closer than holding still | 75.6% | 63.8% |
| Farther than holding still | 12.0% | 16.7% |
| More than 100 m worse | 4.9% | 7.6% |
| Median error, hold → estimate | 249 → 74 m | 281 → 48 m |
| 90th percentile, hold → estimate | 540 → 242 m | 738 → 398 m |
| Mean estimate error when reports moved under 10 m | 44 m | 108 m |

Near-stationary reports accounted for 10.1% of bus and 22.3% of rail comparisons. On the 77, mean error fell from 263 to 106 m. On the Brown Line it fell from 267 to 153 m. The Yellow Line still averaged 397 m across only 606 comparisons. Before a wider launch, test a hold rule for repeated positions against new weeks, holidays, reroutes and disruptions. Check how often a marker appears to pass a rider's stop early.

## How it works

O'Brien and Lehe's [IndyGo paper, Table 2](https://arxiv.org/pdf/2608.31078#page=19) and [transittraj](https://utel-uiuc.github.io/transittraj/) reconstruct distance along a directed path between known observations. Their velocity-aware interpolation uses both ends of a gap. For a live screen the second observation is still unknown, and the CTA sample lacked speed. We use their route-distance representation and monotonicity constraint. The [NextLocation study](https://doi.org/10.1049/itr2.70381) informed the use of historical speeds and resetting at each new report. This prototype uses empirical profiles without a Kalman filter.

1. [Prepare directed shapes](../scripts/cta-motion/shapes.py) from original CTA GTFS. Preserve turns, trip variants and directed rail platform distances. The map's blended drawing tiles lose this information. Resolve full and short trip IDs against route and service date, including GTFS calendar exceptions. Reject ambiguous, unscheduled and out-of-coverage runs. Scope vehicle IDs by operator mode because bus entity numbers can change or collide with train runs.
2. [Learn displacement](../scripts/cta-motion/profiles.sql) per elapsed second from archived pairs. This straight-line proxy can underestimate speed on curves. Include zero movement, reject implausible jumps and require 12 samples per pool. Use 80% median and 20% mean. Pool bus reports by route, roughly 220 × 207 m cells and bearing octant. Pool rail reports by line, roughly 22 × 17 m cells and reported platform, with separate 20, 40 and 60 second horizons to capture dwells.
3. [Blend speeds](../server/src/gtfs_realtime/motion.rs) with weights proportional to sample counts. Start with the route, then three-hour Chicago time, then service weekday. Limit each date to 100 votes in the weekday pool. On the six [CTA holidays](https://www.transitchicago.com/schedules/) use Sunday speeds. Observed-date changes to service eligibility come from GTFS. The speed rule covers the holiday itself. For buses scale the local speed by the time adjustment, bounded to 0.6–1.6 times baseline. For trains let local block history override the clock.
4. Project a fresh report onto the directed shape. Decline opposing bus headings, large offsets, ambiguous crossings and terminal starts. CTA can name a platform several stops ahead, so search the preceding 5 km of track and never go past that platform. Forecast nondecreasing progress for at most 60 seconds on rail or 75 seconds on buses, measured from the vehicle timestamp. Stop at the end of the shape or after 12 waypoints. The browser advances on its one-second clock, holds the endpoint until refresh or expiry, and replaces the estimate on receipt of a new snapshot. A correction can move the icon backward.

## Rust forecast performance

The [Rust predictor](../server/src/gtfs_realtime/motion.rs) builds its trip, service calendar and speed tables at startup. Each [route shape](../server/src/gtfs_realtime/motion/geometry.rs) has cumulative distances and a 500 m grid. The grid only narrows the search. Padding each segment by 53 m keeps all candidates inside the 52 m ambiguity search, including segments across cell boundaries. Projection still uses the original coordinates and double precision. Tracing starts on the matched segment.

On Apple silicon, the median time for 1,000 forecasts fell from **0.865 ms to 0.385 ms** (2.25×). We compared the predictor in `70b1cca` and the indexed version using the same release benchmark and archived inputs. We alternated execution order across four pairs of processes and timed five full passes per process after a warm-up. This includes allocating and dropping each forecast. It excludes model loading, input parsing, scoring, feed decoding and network delivery.

Several future observations can share the same starting report. Keeping one row per distinct starting report and fetch left 348,382 inputs. Ordered by fetch and observation time, these took 0.781 ms per 1,000 before and 0.327 ms after (2.39×).

The original `score_archive` measurement times each prediction separately while alternating among four models. Its median across three runs fell from 1.241 to 0.618 ms per 1,000 reports (2.01×). Use `benchmark_forecasts` for the single model used by the collector.

Both versions returned 502,571 paths across the full 578,423 inputs. We hashed the presence flag and path length as single bytes, followed by the little-endian `f64` bytes of every time offset, latitude and longitude in input order. The digests matched, and the complete error CSVs were byte-identical. Compare digests on the same replay file because regenerating it can change row order.

## Cost

Measurements are local release builds on macOS. Production capacity will depend on hardware, traffic and board settings.

| Resource | Increment |
| --- | --- |
| CTA requests, socket messages, browser timers | Zero. Existing map demand and polling cadence apply. |
| Server forecast CPU | About 0.39 ms per 1,000 reports once per shared refresh in the isolated benchmark above. |
| Server memory and files | Roughly 21 MiB extra idle RSS with forecasting enabled, about 14 MiB more than the original predictor. The two runtime files still total 5.22 MB. |
| Live Belmont test | 583–637 extra gzip bytes for the paths on three snapshots of 22–24 vehicles, comparing the same positions re-encoded with and without paths. At one update per minute that is roughly 0.9 MB per always-visible screen per day. Other boards vary. |
| Client | +369 bytes gzipped across Vite assets. A synthetic Chromium map with 12 vehicles added about 0.11 ms per one-second tick, or 0.26 ms at 96 vehicles. Includes layout, excludes paint, parsing and network. |
| Offline preparation | About 65 seconds with cached input files. Peak RSS about 2.3 GB. Keep this off the serving process. |

Rebuild the image when CTA changes its trip calendars. The daily SQLite timetable importer is independent. Speed profiles stay fixed until the next reviewed training run.

## Reproduce the experiment

Use Python 3.11+, Node, curl, the DuckDB CLI with Parquet support, and the normal Rust toolchain. Allow about 3 GB of local scratch space. The script reuses existing downloads, fetches about 1.5 GB on a cold run and makes no keyed CTA requests. It uses the [archive inventory](https://storage.googleapis.com/parquet.gtfsrt.io/inventory.json) and [CTA static GTFS](https://www.transitchicago.com/downloads/sch_data/google_transit.zip).

```sh
scripts/cta-motion/prepare.sh
CTA_MOTION_DIR="$PWD/.cache/motion" cargo test --locked --release \
  --manifest-path server/Cargo.toml --lib benchmark_forecasts -- --ignored --nocapture
CTA_MOTION_DIR="$PWD/.cache/motion" cargo test --locked --release \
  --manifest-path server/Cargo.toml --lib score_archive -- --ignored --nocapture
duckdb -list -cmd "SET VARIABLE scores='.cache/motion/scores.csv'" < scripts/cta-motion/report.sql
```

Only `shapes.json` and `speeds.csv` under `.cache/motion` are used at runtime. Keep the cache out of Git and the public web root. The evaluated `cta.zip` had SHA-256 `0e233511248e8624c354abacd42c11d27bee3533dfd50d78f9b977401ef6bd70` and covered December 11, 2026 through February 28, 2027. CTA replaces that URL. For a historical rerun place that edition in `.cache/motion/cta.zip` first. The scorer rejects a replay with no forecasts. Check coverage for partial mismatches too. For live use rebuild just the shapes from a current CTA ZIP and restart the server.

```sh
python3 scripts/cta-motion/shapes.py path/to/current-cta.zip .cache/motion/shapes.json
```

Data provided by Chicago Transit Authority. This app is independent of CTA. See [data sources and credits](data-sources.md).
