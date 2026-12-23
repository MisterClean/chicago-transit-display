FROM node:24-bookworm-slim AS web
WORKDIR /work
COPY package*.json ./
RUN npm ci
COPY index.html vite.config.ts tsconfig.json ./
COPY src src
COPY public public
COPY scripts/build-sw.mjs scripts/build-sw.mjs
ARG VITE_PROTOMAPS_API_KEY
ARG VITE_MAP_STYLE_URL
ARG VITE_DIVVY_ENABLED=true
RUN npm run build

# Build the forecast paths and map tiles from the same CTA service edition.
# Only the aggregate speed profiles and directed shapes enter the final image.
FROM python:3.13-slim-bookworm AS motion
ADD https://www.transitchicago.com/downloads/sch_data/google_transit.zip /feeds/cta.zip
COPY scripts/cta-motion/shapes.py /build/shapes.py
RUN python /build/shapes.py /feeds/cta.zip /motion/shapes.json
COPY server/data/cta-speeds.csv.gz /build/cta-speeds.csv.gz
RUN gzip -dc /build/cta-speeds.csv.gz > /motion/speeds.csv && chmod 0644 /motion/*

FROM rust:1.94-bookworm AS rust
WORKDIR /work/server
COPY server/Cargo.toml server/Cargo.lock ./
COPY server/src src
COPY server/build.rs ./
COPY server/data/catalog.json data/catalog.json
RUN cargo build --jobs 1 --locked --release --bin import-routes
# The archives are build inputs. Changed bytes invalidate the geometry layer
# even on CLI builds that receive no Railway deployment ID or Git metadata.
COPY --from=motion /feeds/cta.zip /feeds/cta.zip
COPY --from=motion /motion /motion
ADD https://schedules.metrarail.com/gtfs/schedule.zip /feeds/metra.zip
ADD https://www.pacebus.com/gtfsdownload /feeds/pace.zip
RUN target/release/import-routes ../.cache/routes/transit-routes.geojson /feeds/cta.zip /feeds/metra.zip /feeds/pace.zip \
    && REQUIRE_ROUTE_GEOMETRY=1 cargo test --jobs 1 --locked --release --lib tiles::tests \
    && REQUIRE_ROUTE_GEOMETRY=1 CTA_MOTION_DIR=/motion cargo test --jobs 1 --locked --release --lib packaged_motion_model -- --ignored \
    && REQUIRE_ROUTE_GEOMETRY=1 cargo build --jobs 1 --locked --release --bin near-and-next-server \
    && strip target/release/near-and-next-server

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates util-linux && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 10001 transit && useradd --system --uid 10001 --gid transit --no-create-home transit \
    && install -d -o transit -g transit /data
WORKDIR /app
COPY --from=web /work/dist /app/dist
COPY --from=motion /motion /app/cta-motion
COPY --from=rust /work/server/target/release/near-and-next-server /app/server
COPY scripts/start-server.sh /app/start-server
RUN chmod 0755 /app/start-server
ENV STATIC_DIR=/app/dist DATA_DIR=/data SQLITE_TMPDIR=/data PORT=8080
ENTRYPOINT ["/app/start-server"]
