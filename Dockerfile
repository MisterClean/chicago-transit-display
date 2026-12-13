FROM node:24-bookworm-slim AS web
WORKDIR /work
COPY package*.json ./
RUN npm ci
COPY index.html vite.config.ts tsconfig.json ./
COPY src src
COPY public public
COPY scripts scripts
ARG VITE_PROTOMAPS_API_KEY
ARG VITE_MAP_STYLE_URL
ARG VITE_DIVVY_ENABLED=false
RUN npm run build

FROM rust:1.94-bookworm AS rust
WORKDIR /work/server
COPY server/Cargo.toml server/Cargo.lock ./
COPY server/src src
COPY server/build.rs ./
COPY server/data/catalog.json data/catalog.json
RUN cargo build --jobs 1 --locked --release --bin import-routes
# The archives are build inputs. Changed bytes invalidate the geometry layer
# even on CLI builds that receive no Railway deployment ID or Git metadata.
ADD https://www.transitchicago.com/downloads/sch_data/google_transit.zip /feeds/cta.zip
ADD https://schedules.metrarail.com/gtfs/schedule.zip /feeds/metra.zip
ADD https://www.pacebus.com/gtfsdownload /feeds/pace.zip
RUN target/release/import-routes ../.cache/routes/transit-routes.geojson /feeds/cta.zip /feeds/metra.zip /feeds/pace.zip \
    && REQUIRE_ROUTE_GEOMETRY=1 cargo test --jobs 1 --locked --release --lib tiles::tests \
    && REQUIRE_ROUTE_GEOMETRY=1 cargo build --jobs 1 --locked --release --bin near-and-next-server \
    && strip target/release/near-and-next-server

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates util-linux && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 10001 transit && useradd --system --uid 10001 --gid transit --no-create-home transit \
    && install -d -o transit -g transit /data
WORKDIR /app
COPY --from=web /work/dist /app/dist
COPY --from=rust /work/server/target/release/near-and-next-server /app/server
COPY scripts/start-server.sh /app/start-server
RUN chmod 0755 /app/start-server
ENV STATIC_DIR=/app/dist DATA_DIR=/data SQLITE_TMPDIR=/data PORT=8080
ENTRYPOINT ["/app/start-server"]
