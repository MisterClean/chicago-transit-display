-- The clock is local, the service weekday comes from the run (including
-- after midnight). Holidays are estimated using CTA's Sunday service prior.
SET TimeZone = 'America/Chicago';
SET threads = 5;
CREATE TEMP TABLE speeds AS
SELECT route_id, start_date, isodow(strptime(start_date, '%Y%m%d')) AS weekday,
       1 + hour(to_timestamp(observed)) // 3 AS period,
       floor(lat * if(platform IS NULL, 500, 5000))::INTEGER AS y,
       floor(lon * if(platform IS NULL, 400, 5000))::INTEGER AS x,
       coalesce(platform, floor((bearing + 22.5) / 45)::INTEGER % 8) AS direction,
       if(platform IS NULL, 0, least(60, ((elapsed + 10) // 20) * 20)) AS horizon,
       sqrt(((target_lat - lat) * 111195)^2 + ((target_lon - lon) * 82800)^2) / elapsed AS speed
FROM read_parquet(getvariable('samples'))
WHERE schedule_relationship = 0 AND elapsed >= 10 AND direction IS NOT NULL
  AND speed BETWEEN 0 AND if(platform IS NULL, 22, 30);

-- Zero displacement is evidence of dwell. Keep it. Prefer medians for
-- absolute error, with a small mean component for discrete rail positions.
-- Zero coordinates denote the route, three-hour or weekday/period pool.
COPY (
    WITH pooled AS (
        SELECT route_id, coalesce(y,0) AS cell_y, coalesce(x,0) AS cell_x,
               coalesce(direction, coalesce(weekday,0) * 10 + coalesce(period,0)) AS context,
               coalesce(horizon,0) AS seconds,
               -- Thousands of pings from one Friday still describe one Friday.
               if(weekday IS NULL, count(*), least(count(*), 100 * count(DISTINCT start_date))) AS n,
               round(0.8 * median(speed) + 0.2 * avg(speed), 3) AS mps
        FROM speeds
        GROUP BY GROUPING SETS ((route_id), (route_id, period),
            (route_id, weekday, period), (route_id, y, x, direction),
            (route_id, y, x, direction, horizon))
        HAVING count(*) >= 12 AND (horizon IS NULL OR horizon > 0)
    )
    SELECT * FROM pooled ORDER BY 1,2,3,4,5
) TO (getvariable('output')) (HEADER);
