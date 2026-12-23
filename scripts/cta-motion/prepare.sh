#!/bin/sh
# Fixed, chronological CTA experiment. Never run on the app's request path.
set -eu
cd "$(dirname "$0")/../.."
scripts="$PWD/scripts/cta-motion"
mkdir -p .cache/motion
cd .cache/motion

# Never mix an earlier run's training or test samples into this one.
stage=$(mktemp -d work.XXXXXXXX)
trap 'rm -rf "$stage"' EXIT
mkdir "$stage/train" "$stage/holdout"

download_if_missing() {
    if [ ! -s "$1" ]; then
        curl -fsSL --retry 2 "$2" -o "$stage/download"
        mv "$stage/download" "$1"
    fi
}

base=https://storage.googleapis.com/parquet.gtfsrt.io
download_if_missing inventory.json "$base/inventory.json"
slug=$(node -p "require('./inventory.json').find(x => x.agency_id === 'cta-chicago' && x.feed_type === 'vehicle_positions').base64url")
download_if_missing cta.zip https://www.transitchicago.com/downloads/sch_data/google_transit.zip
python3 "$scripts/shapes.py" cta.zip "$stage/shapes.json"

# UTC partitions. Fit on Dec 8–17. Leave Dec 18 out for development.
# In the test partitions sample the minute at :05, :15, ... past the hour.
for day in 08 09 10 11 12 13 14 15 16 17 19 20 21 22; do
    echo "CTA vehicle positions for 2026-12-$day"
    download_if_missing "$day.parquet" "$base/vehicle_positions/date=2026-12-$day/base64url=$slug/data.parquet"
    if [ "$day" -lt 18 ]; then
        group=train stride=60 offset=0
    else
        group=holdout stride=600 offset=300
    fi
    duckdb -bail -cmd "
        SET VARIABLE input='$day.parquet';
        SET VARIABLE output='$stage/$group/$day.parquet';
        SET VARIABLE stride=$stride;
        SET VARIABLE offset_s=$offset;" < "$scripts/samples.sql"
done
duckdb -bail -cmd "
    SET VARIABLE samples='$stage/train/*.parquet';
    SET VARIABLE output='$stage/speeds.csv';" < "$scripts/profiles.sql"
duckdb -bail -c "COPY (FROM '$stage/holdout/*.parquet') TO '$stage/replay.csv' (HEADER);"
mv "$stage/shapes.json" "$stage/speeds.csv" "$stage/replay.csv" .
