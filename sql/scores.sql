-- Turn raw metrics into 0-100 sub-scores.
--
-- PERCENTILE parts: score = share of counties this county beats, 0-100.
-- Percentile rank ignores units and is not thrown off by extreme outliers.
-- Ties get the AVERAGE of the ranks they span:
--     pct = (rank - 1 + (ties - 1) / 2) / (n - 1) * 100
-- "Lower is better" metrics are negated first, so higher always wins.
-- Counties with a NULL metric are left out of n and get a NULL part.
-- Percentiles are relative to whatever counties are loaded.
--
-- BAND parts: fixed curves via piecewise() (sql/functions.sql), for metrics
-- where "good" is a range. The curve points below are the tuning knobs.
--
-- COMBINED criteria average whichever of their parts exist.

TRUNCATE county_scores;

WITH long AS (
    -- One row per county per percentile metric: (geoid, metric, value),
    -- with "lower is better" metrics negated.
    SELECT geoid, m.metric, m.value
    FROM county_metrics,
    LATERAL (VALUES
        ('ghi_winter',       ghi_winter),
        ('ghi_annual',       ghi_annual),
        ('frost_free_days',  frost_free_days),
        ('pct_lcc_1_3',      pct_lcc_1_3),
        ('pct_prime',        pct_prime),
        ('pct_gentle_slope', pct_gentle_slope),
        ('density',          -density_per_sqmi),     -- lower better
        ('rucc',             rucc_2023),             -- higher = more rural = better
        ('pop_change',       -pop_change_pct),       -- lower better
        ('home_value',       -home_value),           -- lower better
        ('farmland_value',   -farmland_value_acre),  -- lower better
        ('loss_rate',        -loss_rate_pct),        -- lower better
        ('small_farms',      small_farms_per_1k)
    ) AS m(metric, value)
    WHERE m.value IS NOT NULL
),
ranked AS (
    SELECT geoid, metric,
           (rank() OVER (PARTITION BY metric ORDER BY value) - 1
            + (count(*) OVER (PARTITION BY metric, value) - 1) / 2.0)
           / NULLIF(count(*) OVER (PARTITION BY metric) - 1, 0) * 100 AS pct
    FROM long
),
p AS (
    -- Back to one row per county, one column per percentile.
    SELECT c.geoid,
           max(r.pct) FILTER (WHERE r.metric = 'ghi_winter')       AS winter,
           max(r.pct) FILTER (WHERE r.metric = 'ghi_annual')       AS annual,
           max(r.pct) FILTER (WHERE r.metric = 'frost_free_days')  AS ffd,
           max(r.pct) FILTER (WHERE r.metric = 'pct_lcc_1_3')      AS lcc,
           max(r.pct) FILTER (WHERE r.metric = 'pct_prime')        AS prime,
           max(r.pct) FILTER (WHERE r.metric = 'pct_gentle_slope') AS gentle,
           max(r.pct) FILTER (WHERE r.metric = 'density')          AS density,
           max(r.pct) FILTER (WHERE r.metric = 'rucc')             AS rucc,
           max(r.pct) FILTER (WHERE r.metric = 'pop_change')       AS pop_change,
           max(r.pct) FILTER (WHERE r.metric = 'home_value')       AS home,
           max(r.pct) FILTER (WHERE r.metric = 'farmland_value')   AS farmland,
           max(r.pct) FILTER (WHERE r.metric = 'loss_rate')        AS loss,
           max(r.pct) FILTER (WHERE r.metric = 'small_farms')      AS farms
    FROM counties c
    LEFT JOIN ranked r USING (geoid)
    GROUP BY c.geoid
),
s AS (
    SELECT p.geoid,
        -- #1 Solar: winter counts double
        (2 * p.winter + p.annual) / 3                                         AS solar_score,
        -- #2 Growing season
        p.ffd                                                                 AS growing_score,
        -- #3 Rainfall band (inches/year): 100 from 30 to 55
        piecewise(m.precip_in, ARRAY[10, 20, 30, 55, 80, 110], ARRAY[0, 60, 100, 100, 50, 0]) AS rain_score,
        -- #4 Soil: capability class I-III and prime farmland
        (SELECT avg(v) FROM unnest(ARRAY[p.lcc, p.prime]) v)                  AS soil_score,
        -- #5 Terrain: gentle land, plus relief band (m, P10-P90): 100 from 60 to 400
        (SELECT avg(v) FROM unnest(ARRAY[
            p.gentle,
            piecewise(m.relief_m, ARRAY[0, 60, 400, 800, 1500], ARRAY[50, 100, 100, 50, 0])]) v) AS terrain_score,
        -- #6 Rural and private: low density, high rural-urban code
        (SELECT avg(v) FROM unnest(ARRAY[p.density, p.rucc]) v)               AS rural_score,
        -- #7 Not too remote: typical spot's miles to a 10k+ town; 100 from 8 to 30
        piecewise(m.miles_to_town, ARRAY[0, 8, 30, 60, 100], ARRAY[30, 100, 100, 50, 0]) AS remote_score,
        -- #8 Low in-migration
        p.pop_change                                                          AS migration_score,
        -- #9 Low cost: home value and farmland value
        (SELECT avg(v) FROM unnest(ARRAY[p.home, p.farmland]) v)              AS cost_score,
        -- #10 Natural hazards: building loss rate
        p.loss                                                                AS hazard_score,
        -- #11 Community: small farms per 1,000 residents
        p.farms                                                               AS community_score,
        -- #12 No state income tax
        CASE WHEN m.has_income_tax IS NULL THEN NULL
             WHEN m.has_income_tax THEN 0 ELSE 100 END                        AS tax_score
    FROM p
    JOIN county_metrics m USING (geoid)
)
INSERT INTO county_scores (geoid, solar_score, growing_score, rain_score, soil_score, terrain_score,
                           rural_score, remote_score, migration_score, cost_score, hazard_score,
                           community_score, tax_score, n_scores)
SELECT s.*,
       12 - num_nulls(solar_score, growing_score, rain_score, soil_score, terrain_score, rural_score,
                      remote_score, migration_score, cost_score, hazard_score, community_score, tax_score)
FROM s;
