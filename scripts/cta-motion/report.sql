CREATE VIEW scores AS FROM read_csv(getvariable('scores'));
SELECT mode, count(*) AS comparisons, round(avg((points > 0)::INT)*100,1) AS projected_pct,
       round(avg(held),1) AS held_mae, round(avg(simple),1) AS flat_mae,
       round(avg(spatial),1) AS spatial_mae, round(avg(hourly),1) AS time_mae, round(avg(estimate),1) AS model_mae,
       round(median(estimate),1) AS model_median,
       round(quantile_cont(held,0.9),1) AS held_p90, round(quantile_cont(estimate,0.9),1) AS model_p90,
       round(avg((estimate>held)::INT)*100,1) AS worse_pct,
       round(avg((estimate>held+100)::INT)*100,1) AS worse_by_100m_pct
FROM scores GROUP BY mode ORDER BY mode;
SELECT mode, floor(ahead / 20)::INT * 20 AS seconds_since_fetch,
       count(*) AS comparisons, round(avg(held),1) AS held_mae, round(avg(simple),1) AS flat_mae,
       round(avg(estimate),1) AS model_mae
FROM scores GROUP BY ALL ORDER BY 1,2;
SELECT mode, count(DISTINCT route) AS routes,
       round(avg((estimate < held)::INT)*100,1) AS improved_pct,
       round(avg((held < 10)::INT)*100,1) AS near_stationary_pct,
       round(avg(estimate) FILTER (WHERE held < 10),1) AS near_stationary_mae,
       round(avg(estimate) FILTER (WHERE held >= 10),1) AS moving_mae
FROM scores GROUP BY mode ORDER BY mode;
