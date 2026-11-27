-- Build county_metrics: one row per county, one column per raw metric.
--
-- Area (M1 placeholder), two ways:
-- 1) area_sqmi: measured from the geometry. Geometries are stored in EPSG:4326
--    (degrees). Areas in degrees are meaningless, and a degree of longitude
--    shrinks as you go north, so we first project to EPSG:5070 (CONUS Albers
--    Equal Area), whose units are meters and which keeps areas true.
--    This includes inland lakes and rivers, so it is close to ALAND + AWATER.
-- 2) land_area_sqmi: the Census's own land-only figure (ALAND).
-- 1 square mile = 2,589,988.11 square meters.
--
-- Raster metrics come from zonal_values (long format: geoid, metric, value).
-- "max(value) FILTER (WHERE metric = 'x')" pivots one metric into one column;
-- there is only one row per county per metric, so max() just picks it.
WITH z AS (
    SELECT geoid,
           max(value) FILTER (WHERE metric = 'precip_in')  AS precip_in,
           max(value) FILTER (WHERE metric = 'ghi_annual') AS ghi_annual,
           max(value) FILTER (WHERE metric = 'frost_free_days') AS frost_free_days,
           -- Winter = Dec-Feb, each month weighted by its length in days
           -- (February averages 28.25 days counting leap years).
           (31 * max(value) FILTER (WHERE metric = 'ghi_dec')
          + 31 * max(value) FILTER (WHERE metric = 'ghi_jan')
          + 28.25 * max(value) FILTER (WHERE metric = 'ghi_feb')) / 90.25 AS ghi_winter
    FROM zonal_values
    GROUP BY geoid
)
INSERT INTO county_metrics (geoid, area_sqmi, land_area_sqmi, precip_in, ghi_annual, ghi_winter, frost_free_days)
SELECT c.geoid,
       ST_Area(ST_Transform(c.geom, 5070)) / 2589988.11,
       c.aland_m2 / 2589988.11,
       z.precip_in,
       z.ghi_annual,
       z.ghi_winter,
       z.frost_free_days
FROM counties c
LEFT JOIN z USING (geoid)
ON CONFLICT (geoid) DO UPDATE
    SET area_sqmi      = EXCLUDED.area_sqmi,
        land_area_sqmi = EXCLUDED.land_area_sqmi,
        precip_in      = EXCLUDED.precip_in,
        ghi_annual     = EXCLUDED.ghi_annual,
        ghi_winter     = EXCLUDED.ghi_winter,
        frost_free_days = EXCLUDED.frost_free_days;
