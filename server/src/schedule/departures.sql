WITH days AS MATERIALIZED (
    SELECT DISTINCT day, epoch FROM service_day WHERE day BETWEEN :first AND :last
), candidates AS (
    SELECT days.epoch + d.sec AS at, days.day, t.source AS trip, d.seq,
           t.route, t.color, coalesce(nullif(c.headsign, ''), t.headsign) AS destination
    FROM days CROSS JOIN departure d
    JOIN trip t ON t.id = d.trip
    JOIN call c ON (c.trip, c.seq) = (d.trip, d.seq)
    JOIN service_day sd ON (sd.service, sd.day) = (t.service, days.day)
    WHERE d.place = :place AND d.sec BETWEEN :now - days.epoch AND :until - days.epoch
      AND (:route IS NULL OR t.route = :route)
      AND (:destination IS NULL OR destination = :destination COLLATE NOCASE)
), ranked AS (
    SELECT *, row_number() OVER (PARTITION BY route, destination ORDER BY at, trip, seq) AS position
    FROM candidates
)
SELECT at, day, trip, seq, route, destination, color FROM ranked
WHERE position <= :per_direction ORDER BY at, trip, seq LIMIT 100
