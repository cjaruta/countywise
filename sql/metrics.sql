-- Build county_metrics: one row per county, one column per raw metric.
-- Re-run from scratch each time (TRUNCATE + INSERT), so it always reflects
-- exactly what is in counties and raw_values.
--
-- Area, two ways:
-- 1) area_sqmi: measured from the geometry. Geometries are stored in EPSG:4326
--    (degrees). Areas in degrees are meaningless, and a degree of longitude
--    shrinks as you go north, so we first project to EPSG:5070 (CONUS Albers
--    Equal Area), whose units are meters and which keeps areas true.
-- 2) land_area_sqmi: the Census's own land-only figure (ALAND). Used for density.
-- 1 square mile = 2,589,988.11 square meters.
--
-- Everything else comes from raw_values (long format: geoid, metric, value).
-- "max(value) FILTER (WHERE metric = 'x')" pivots one metric into one column;
-- there is only one row per county per metric, so max() just picks it.

TRUNCATE county_metrics CASCADE;

WITH r AS (
    SELECT geoid,
           max(value) FILTER (WHERE metric = 'precip_in')           AS precip_in,
           max(value) FILTER (WHERE metric = 'ghi_annual')          AS ghi_annual,
           -- Winter = Dec-Feb, each month weighted by its length in days
           -- (February averages 28.25 days counting leap years).
           (31 * max(value) FILTER (WHERE metric = 'ghi_dec')
          + 31 * max(value) FILTER (WHERE metric = 'ghi_jan')
          + 28.25 * max(value) FILTER (WHERE metric = 'ghi_feb')) / 90.25 AS ghi_winter,
           max(value) FILTER (WHERE metric = 'frost_free_days')     AS frost_free_days,
           max(value) FILTER (WHERE metric = 'pct_lcc_1_3')         AS pct_lcc_1_3,
           max(value) FILTER (WHERE metric = 'pct_prime')           AS pct_prime,
           max(value) FILTER (WHERE metric = 'pct_gentle_slope')    AS pct_gentle_slope,
           max(value) FILTER (WHERE metric = 'relief_m')            AS relief_m,
           max(value) FILTER (WHERE metric = 'pop_2025')            AS pop_2025,
           max(value) FILTER (WHERE metric = 'rucc_2023')           AS rucc_2023,
           max(value) FILTER (WHERE metric = 'pop_change_pct')      AS pop_change_pct,
           max(value) FILTER (WHERE metric = 'home_value')          AS home_value,
           max(value) FILTER (WHERE metric = 'farmland_value_acre') AS farmland_value_acre,
           max(value) FILTER (WHERE metric = 'loss_rate_pct')       AS loss_rate_pct,
           max(value) FILTER (WHERE metric = 'small_farms')         AS small_farms
    FROM raw_values
    GROUP BY geoid
)
INSERT INTO county_metrics (
    geoid, area_sqmi, land_area_sqmi,
    precip_in, ghi_annual, ghi_winter, frost_free_days,
    pct_lcc_1_3, pct_prime, pct_gentle_slope, relief_m,
    pop_2025, density_per_sqmi, rucc_2023, miles_to_town, nearest_town,
    pop_change_pct, home_value, farmland_value_acre, loss_rate_pct,
    small_farms, small_farms_per_1k, has_income_tax)
SELECT c.geoid,
       ST_Area(ST_Transform(c.geom, 5070)) / 2589988.11,
       c.aland_m2 / 2589988.11,
       r.precip_in, r.ghi_annual, r.ghi_winter, r.frost_free_days,
       r.pct_lcc_1_3, r.pct_prime, r.pct_gentle_slope, r.relief_m,
       r.pop_2025,
       -- People per square mile of LAND (lakes don't hold houses)
       r.pop_2025 / NULLIF(c.aland_m2 / 2589988.11, 0),
       r.rucc_2023,
       t.miles, t.town_name,
       r.pop_change_pct, r.home_value, r.farmland_value_acre, r.loss_rate_pct,
       r.small_farms,
       r.small_farms / NULLIF(r.pop_2025, 0) * 1000,
       s.has_income_tax
FROM counties c
LEFT JOIN r USING (geoid)
LEFT JOIN county_remoteness t USING (geoid)
LEFT JOIN state_income_tax s USING (state_abbr);
