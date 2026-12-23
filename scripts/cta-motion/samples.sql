-- Run per UTC partition. A bus entity_id can be a row number that changes
-- every snapshot. The descriptor and service date identify one vehicle run.
SET TimeZone = 'America/Chicago';
SET threads = 5;
CREATE TEMP TABLE reports AS
SELECT vehicle_id, trip_id, start_date, route_id, timestamp AS observed,
       epoch(fetch_timestamp) AS fetched, feed_timestamp,
       latitude::DOUBLE AS lat, longitude::DOUBLE AS lon, bearing,
       try_cast(stop_id AS INTEGER) AS platform, schedule_relationship
FROM read_parquet(getvariable('input'))
WHERE NOT coalesce(is_deleted, false) AND schedule_relationship IN (0,1,2,5,6,8)
  AND latitude BETWEEN 41.60 AND 42.10 AND longitude BETWEEN -88 AND -87.45
  AND timestamp IS NOT NULL AND vehicle_id IS NOT NULL AND trip_id IS NOT NULL;

-- One poll per minute. For testing, score every distinct position observed
-- *during* the next minute, even if the provider delivered it later. Never
-- credit a prediction made after its target was already observed.
COPY (
    WITH anchors AS (
        SELECT * FROM reports
        WHERE (feed_timestamp + 10 + getvariable('offset_s')) % getvariable('stride') < 20
          AND fetched - observed BETWEEN 0 AND 90 AND observed <= feed_timestamp
    )
    SELECT a.route_id, a.trip_id, a.start_date, a.schedule_relationship, a.observed,
           a.lat, a.lon, a.bearing, a.platform, a.fetched,
           b.observed - a.observed AS elapsed, b.lat AS target_lat, b.lon AS target_lon
    FROM anchors a JOIN reports b USING (vehicle_id, trip_id, start_date, route_id)
    WHERE b.fetched > a.fetched AND b.fetched < a.fetched + 180
      AND b.observed > a.fetched AND b.observed < a.fetched + 60
      AND b.observed - a.observed < 90
    QUALIFY row_number() OVER (
        PARTITION BY a.vehicle_id, a.trip_id, a.start_date, a.route_id, a.fetched, b.observed
        ORDER BY b.fetched
    ) = 1
) TO (getvariable('output')) (FORMAT PARQUET);
