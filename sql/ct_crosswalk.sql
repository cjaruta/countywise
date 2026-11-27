-- Move source_values (NASS, SSURGO) into raw_values for the loaded counties.
--
-- Everywhere except Connecticut, the sources' county codes match ours, so the
-- values copy straight across. Connecticut replaced its 8 counties with 9
-- "planning regions" in 2022 (new codes 09110-09190), but the 2022 Census of
-- Agriculture and SSURGO still use the old counties. For each planning region we
-- look at how much of its area falls in each old county (ct_old_counties,
-- 2020 boundaries) and:
--   * rates ($/acre, % of land): area-weighted AVERAGE of the old counties' values
--   * counts (farms): SUM of each old county's count times the share of that
--     old county's area that lies in the region
-- This assumes values are spread evenly across each old county.

DELETE FROM raw_values WHERE metric IN (SELECT DISTINCT metric FROM source_values);

-- 1) Direct matches (all states; Connecticut's new codes simply won't match).
INSERT INTO raw_values (geoid, metric, value)
SELECT n.geoid, n.metric, n.value
FROM source_values n
JOIN counties c USING (geoid);

-- 2) Connecticut planning regions, only if any are loaded.
WITH overlap AS (
    -- Area (m2, equal-area projection) of each region / old-county intersection.
    SELECT r.geoid AS region, o.geoid AS old,
           ST_Area(ST_Transform(ST_Intersection(r.geom, o.geom), 5070)) AS a_m2,
           ST_Area(ST_Transform(o.geom, 5070)) AS old_m2
    FROM counties r
    JOIN ct_old_counties o ON ST_Intersects(r.geom, o.geom)
    WHERE r.statefp = '09'
),
shares AS (
    SELECT region, old, a_m2,
           a_m2 / sum(a_m2) OVER (PARTITION BY region) AS share_of_region,
           a_m2 / old_m2 AS share_of_old
    FROM overlap
    WHERE a_m2 > 1e5   -- ignore sliver overlaps from boundary mismatches (< 0.1 km2)
)
INSERT INTO raw_values (geoid, metric, value)
SELECT s.region, n.metric,
       CASE WHEN n.metric = 'small_farms'
            THEN sum(n.value * s.share_of_old)                       -- count
            ELSE sum(n.value * s.share_of_region) / sum(s.share_of_region)  -- rate
       END
FROM shares s
JOIN source_values n ON n.geoid = s.old
GROUP BY s.region, n.metric
ON CONFLICT (geoid, metric) DO UPDATE SET value = EXCLUDED.value;
