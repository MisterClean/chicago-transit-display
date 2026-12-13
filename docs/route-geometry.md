# Route geometry

The generated map source (`.cache/routes/transit-routes.geojson`) has one WGS 84 MultiLineString per agency and route. Paths represent the combined coverage of trips in a feed, including branches, short turns and seasonal variants. The overlay makes no claim about which trips run today. Keep using the original GTFS for timetables, distances along trips, navigation and matching vehicles to trips.

## Refresh

Each fresh [Docker build](../Dockerfile) compiles the importer, downloads the three public feeds, validates the generated geometry, runs tile tests and embeds the tiles in the server. A bad download, missing output or failed check stops the build before rollout. No feed ZIPs, GeoJSON, shapefiles or tile archives need to be committed. The final image excludes the importer, ZIPs and intermediate geometry.

The [scheduled check](../.github/workflows/route-geometry.yml) runs on Mondays and Thursdays at 11:27 UTC after the workflow lands on the default branch. It also supports manual runs. It caches only per-route SHA-256 fingerprints and reports added (+), changed (~) and removed (-) routes in the Actions summary. A cache miss establishes a new baseline. The comparison is with the previous successful check and does not change production. Review route changes and trigger a fresh image build to pick them up.

For local development, run these commands from the repository root. A clean Cargo checkout builds without network access to transit agencies. Until the importer runs and the server is rebuilt, the route manifest returns HTTP 503 and the rest of the board works normally.

```sh
cargo run --release --locked --manifest-path server/Cargo.toml --bin import-routes
REQUIRE_ROUTE_GEOMETRY=1 cargo test --locked --manifest-path server/Cargo.toml
cargo run --locked --manifest-path server/Cargo.toml --bin near-and-next-server
```

Use `server/target/release/import-routes --check` to compare the latest feeds with an existing local snapshot without writing it. It exits nonzero on a change, missing snapshot or invalid feed. To review a candidate from local archives, use CTA, Metra, Pace order.

```sh
cp .cache/routes/transit-routes.geojson .cache/routes/candidate.geojson
server/target/release/import-routes .cache/routes/candidate.geojson .cache/routes/cta.zip .cache/routes/metra.zip .cache/routes/pace.zip
```

Compare the changed routes in a GIS. Check the Loop corners, station approaches, street couplets, branches and terminals. The importer sorts by route and geometry, compares features and replaces its output atomically. On an existing local snapshot, schedule-only changes keep the existing timestamp and archive hashes. Fresh builds date the new import. Identical tile content and index produce the same tile version.

For ESRI Shapefiles, install GDAL and zip and run `node scripts/export-route-shapes.mjs`. The default output is `.cache/route-shapes/`, with one ZIP per agency. A destination directory can be passed as the first argument. Each ZIP includes the CRS, encoding, data notice, snapshot date and input provenance.

## What the batch does

1. The [importer](../server/src/bin/import-routes.rs) resolves trip references against each agency’s routes and shapes, sorts by sequence, checks regional bounds and rejects missing or degenerate shapes. Coverage floors are 100 CTA bus routes, eight CTA rail lines, ten Metra lines and 100 suburban bus routes. Review these if an agency substantially reorganizes service.
2. The [geometry processor](../server/src/bin/route_geometry/mod.rs) works in approximate local metres. It removes brief bus curb excursions before simplifying and centers nearby parallel lanes of the same route within a 17 m envelope. It preserves separately routed streets. A rail point swap needs a matching run of four coordinates in the corrected order. Retraced stems are drawn once.
3. [Circular arcs](../server/src/cartography.rs) meet both straight approaches tangentially. Turn radius is limited by the length of both approaches and the allowable displacement from a corner, 4 m on buses and 7 m on rail. The longest alignment is drawn first. A spatial index identifies uncovered portions of other variants, sampling at most 5 m apart. Short divergences inside the same street can be combined.
4. The batch checks original vertices and samples edges at intervals of at most 10 m. A source point must be within 25 m of its bus overlay or 12 m of its rail overlay. In reverse, a new stroke must stay within 16 m or 10 m of the cleaned alignment. Corrected rail sequences are used for the edge check. These limits measure proximity to the feed. Errors shared by all agency variants can persist.
5. The [tile compiler](../server/build.rs) spreads approximately parallel tracks within 3.5 m of each other for each rail network separately. The [ordering](../server/src/rail_layout.rs) uses a stable Chicago line order and the local guide direction. Tracks converge on the same guide along a shared curve. Spacing tapers near splits and caps at 5.5 m between neighbors to limit displacement at city scale. This is a visual offset, excluded from GIS exports. Lines can still overlap at small scales or cross at interlockings.

## Design references

- [Transit’s technical account](https://blog.transitapp.com/how-we-built-the-worlds-prettiest-auto-generated-transit-maps-12d0c6fa502f/) describes OSM matching, shared corridors, ordering and the Chicago problem of tight curves on shared tracks. Its use of straight approaches and circular arcs informed the turn geometry.
- [Patrick Brosi’s LOOM paper](https://ad-publications.cs.uni-freiburg.de/smw-brosi.pdf) and the [open implementation](https://github.com/ad-freiburg/loom) separate route extraction, overlap removal, ordering and rendering. Keeping geography and drawing offsets separate lets the same snapshot support both exports and the map.
- [GTFS shape guidance](https://gtfs.org/resources/gtfs-schedule-feature-guides/shapes/) recommends following roadway or track centerlines, avoiding jogs toward boarding points and providing sufficient detail through bends.

This implementation uses the supplied alignments and a local spatial index. It does not require an external street graph, an OSM routing service or a global line-order optimizer. If a future route consistently misses a real street or track, investigate the source data and consider [pfaedle](https://github.com/ad-freiburg/pfaedle) for a separately reviewed map-matching step.

## Railway

The [Dockerfile](../Dockerfile) uses [remote ADD inputs](https://docs.docker.com/reference/dockerfile/#adding-files-from-a-url) for the agency ZIPs. A change to any archive invalidates the geometry layer while leaving the Rust dependency layers reusable. Keep these URLs synchronized with the importer's source list. [Reusing an existing Railway image](https://docs.railway.com/builds/skipped-builds) or restarting a container preserves its existing tiles. To force a fresh local build, use `docker build --no-cache -t chicago-display .`. To roll back a production map, restore the previously successful image. The server compiles versioned vector tiles at zooms 8–16. It generalizes long strokes before clipping and keeps extra precision at the highest zoom. The serving process looks up borrowed byte ranges in the executable. It maintains no route graph, spatial index or parsed GeoJSON in heap memory. The separate daily CTA and Metra timetable refresh is unchanged.

The December 2026 build produced 13,669 nonempty tiles totaling 3,865,739 bytes, plus the sorted lookup table. At zoom 12 the largest tile was 9,591 bytes, down from 43,718 bytes in the September snapshot. This comparison includes different network coverage. Tile storage and resident memory are separate measurements. See [board delivery](board-delivery.md) for the manifest and cache policy.
