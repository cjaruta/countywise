-- Placeholder metrics for M1: county area in square miles, two ways.
--
-- 1) area_sqmi: measured from the geometry. Geometries are stored in EPSG:4326
--    (degrees). Areas in degrees are meaningless, and a degree of longitude
--    shrinks as you go north, so we first project to EPSG:5070 (CONUS Albers
--    Equal Area), whose units are meters and which keeps areas true.
--    This includes inland lakes and rivers, so it is close to ALAND + AWATER.
-- 2) land_area_sqmi: the Census's own land-only figure (ALAND).
--
-- 1 square mile = 2,589,988.11 square meters.
INSERT INTO county_metrics (geoid, area_sqmi, land_area_sqmi)
SELECT geoid,
       ST_Area(ST_Transform(geom, 5070)) / 2589988.11,
       aland_m2 / 2589988.11
FROM counties
ON CONFLICT (geoid) DO UPDATE
    SET area_sqmi      = EXCLUDED.area_sqmi,
        land_area_sqmi = EXCLUDED.land_area_sqmi;
