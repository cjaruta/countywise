-- Turn raw metrics into 0-100 sub-scores.
--
-- PERCENTILE criteria: score = share of counties this county beats, 0-100.
-- Percentile rank ignores units and is not thrown off by extreme outliers.
-- Ties get the AVERAGE of the ranks they span, so identical values score
-- identically and the scale stays centered:
--     pct = (rank - 1 + (ties - 1) / 2) / (n - 1) * 100
-- Counties with a NULL metric get a NULL score ("no data"), and are left out
-- of n, so missing data never drags anyone else's percentile around.
--
-- BAND criteria (rainfall): a fixed curve in inches, not a percentile, because
-- "good" is a range, not "more is better". Tune the constants in `band` below.
--
-- Percentiles are relative to whatever counties are loaded. With only
-- Tennessee loaded, a 90 means "better than 90% of Tennessee counties".

TRUNCATE county_scores;

WITH pct AS (
    SELECT geoid,
           -- frost-free days: more is better
           CASE WHEN frost_free_days IS NOT NULL THEN
               (rank() OVER w_ffd - 1 + (count(*) OVER (PARTITION BY frost_free_days) - 1) / 2.0)
               / NULLIF(count(frost_free_days) OVER () - 1, 0) * 100 END AS ffd_pct,
           CASE WHEN ghi_winter IS NOT NULL THEN
               (rank() OVER w_win - 1 + (count(*) OVER (PARTITION BY ghi_winter) - 1) / 2.0)
               / NULLIF(count(ghi_winter) OVER () - 1, 0) * 100 END AS winter_pct,
           CASE WHEN ghi_annual IS NOT NULL THEN
               (rank() OVER w_ann - 1 + (count(*) OVER (PARTITION BY ghi_annual) - 1) / 2.0)
               / NULLIF(count(ghi_annual) OVER () - 1, 0) * 100 END AS annual_pct,
           precip_in
    FROM county_metrics
    -- NULLS LAST: NULL rows sort after every real value, so they never take a
    -- rank ahead of one; the CASE above then gives them a NULL score.
    WINDOW w_ffd AS (ORDER BY frost_free_days NULLS LAST),
           w_win AS (ORDER BY ghi_winter NULLS LAST),
           w_ann AS (ORDER BY ghi_annual NULLS LAST)
),
band AS (
    -- Rainfall curve (inches/year). Score 100 inside [band_lo, band_hi].
    SELECT 10.0 AS zero_dry,   -- at or below: 0
           20.0 AS dry,        -- 60 here ("penalize below 20")
           30.0 AS band_lo,    -- 100 from here...
           55.0 AS band_hi,    -- ...to here
           80.0 AS wet,        -- 50 here
           110.0 AS zero_wet   -- at or above: 0
)
INSERT INTO county_scores (geoid, solar_score, growing_score, rain_score)
SELECT p.geoid,
       -- Solar: winter counts double (2/3 winter, 1/3 annual).
       (2 * p.winter_pct + p.annual_pct) / 3,
       p.ffd_pct,
       CASE
           WHEN p.precip_in IS NULL      THEN NULL
           WHEN p.precip_in <= b.zero_dry THEN 0
           WHEN p.precip_in <  b.dry      THEN 60 * (p.precip_in - b.zero_dry) / (b.dry - b.zero_dry)
           WHEN p.precip_in <  b.band_lo  THEN 60 + 40 * (p.precip_in - b.dry) / (b.band_lo - b.dry)
           WHEN p.precip_in <= b.band_hi  THEN 100
           WHEN p.precip_in <= b.wet      THEN 100 - 50 * (p.precip_in - b.band_hi) / (b.wet - b.band_hi)
           WHEN p.precip_in <  b.zero_wet THEN 50 - 50 * (p.precip_in - b.wet) / (b.zero_wet - b.wet)
           ELSE 0
       END
FROM pct p CROSS JOIN band b;
