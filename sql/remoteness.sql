-- Criterion 7: how far is a typical spot in the county from a town of 10k+?
--
-- 1) Lay a 5 km square grid over each county (in EPSG:5070, so cells are true
--    5 km squares) and keep cell centers that fall inside the county.
-- 2) For every grid point, find the nearest urban area of 10,000+ people and
--    measure the distance to its edge (0 if the point is inside town).
-- 3) miles_to_town = the MEDIAN of those distances: half the county's land is
--    closer to town than this, half is farther.
--    Tiny counties (e.g. Virginia's 2-7 sq mi independent cities) may contain no
--    grid point; for them we measure from one point inside the county instead.
--
-- We also record the nearest town to the county's center of population, for
-- display ("Nearest town: ..."). Connecticut's planning regions have no 2020
-- population center, so they fall back to a point inside the region.
--
-- PostGIS ideas here:
-- * ST_SquareGrid builds the grid cells covering a geometry.
-- * KNN search: "ORDER BY geom <-> point LIMIT 1" uses the spatial index to
--   find the nearest town without measuring every one.
-- * EPSG:5070 is equal-area, not equidistant, but over a few dozen miles its
--   distances are within about 1-2% of true distance, which is plenty here.

TRUNCATE county_remoteness;

DROP TABLE IF EXISTS towns_5070;
CREATE TEMP TABLE towns_5070 AS
SELECT name, ST_Transform(geom, 5070) AS geom FROM towns;
CREATE INDEX ON towns_5070 USING gist (geom);
ANALYZE towns_5070;

WITH county_5070 AS (
    SELECT geoid, ST_Transform(geom, 5070) AS geom FROM counties
),
grid AS (
    SELECT c.geoid, ST_Centroid(g.geom) AS pt
    FROM county_5070 c
    CROSS JOIN LATERAL ST_SquareGrid(5000, c.geom) AS g
    WHERE ST_Intersects(c.geom, ST_Centroid(g.geom))
),
point_dist AS (
    SELECT g.geoid,
           (SELECT ST_Distance(t.geom, g.pt) FROM towns_5070 t ORDER BY t.geom <-> g.pt LIMIT 1) AS meters
    FROM grid g
),
typical AS (
    SELECT geoid, percentile_cont(0.5) WITHIN GROUP (ORDER BY meters) / 1609.344 AS miles
    FROM point_dist
    GROUP BY geoid
),
named AS (
    SELECT c.geoid,
           (SELECT t.name FROM towns_5070 t
            ORDER BY t.geom <-> ST_Transform(COALESCE(pc.geom, ST_PointOnSurface(c.geom)), 5070)
            LIMIT 1) AS town_name
    FROM counties c
    LEFT JOIN county_popcenters pc USING (geoid)
)
INSERT INTO county_remoteness (geoid, town_name, miles)
SELECT n.geoid, n.town_name,
       COALESCE(t.miles,
                (SELECT ST_Distance(tw.geom, ST_Transform(ST_PointOnSurface(c.geom), 5070))
                 FROM towns_5070 tw
                 ORDER BY tw.geom <-> ST_Transform(ST_PointOnSurface(c.geom), 5070)
                 LIMIT 1) / 1609.344)
FROM named n
JOIN counties c USING (geoid)
LEFT JOIN typical t USING (geoid);
