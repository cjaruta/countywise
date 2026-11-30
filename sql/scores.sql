-- Turn raw metrics into 0-100 sub-scores.
--
-- This file is the DEFAULT scoring profile (SPEC). The browser can re-score
-- with the user's own settings from the same inputs (web/scoring.js), and a
-- browser test checks that its defaults reproduce these numbers.
--
-- PERCENTILE parts: share of counties this county beats, 0-100, from
-- county_pct (sql/percentiles.sql). "Lower is better" parts use 100 - pct.
--
-- BAND parts: fixed curves via piecewise() (sql/functions.sql), for metrics
-- where "good" is a range. The curve points below are the tuning knobs.
--
-- COMBINED criteria average whichever of their parts exist.

TRUNCATE county_scores;

WITH lh AS (
    -- Percentiles come from sql/percentiles.sql (low-to-high). For "lower is
    -- better" metrics the default profile uses 100 - pct.
    SELECT geoid, metric, pct FROM county_pct
),
p AS (
    -- One row per county, one column per percentile part (direction applied).
    SELECT c.geoid,
           max(lh.pct)       FILTER (WHERE lh.metric = 'ghi_winter')          AS winter,
           max(lh.pct)       FILTER (WHERE lh.metric = 'ghi_annual')          AS annual,
           max(lh.pct)       FILTER (WHERE lh.metric = 'frost_free_days')     AS ffd,
           max(lh.pct)       FILTER (WHERE lh.metric = 'pct_lcc_1_3')         AS lcc,
           max(lh.pct)       FILTER (WHERE lh.metric = 'pct_prime')           AS prime,
           max(lh.pct)       FILTER (WHERE lh.metric = 'pct_gentle_slope')    AS gentle,
           100 - max(lh.pct) FILTER (WHERE lh.metric = 'density_per_sqmi')    AS density,   -- lower better
           max(lh.pct)       FILTER (WHERE lh.metric = 'rucc_2023')           AS rucc,      -- higher = more rural
           100 - max(lh.pct) FILTER (WHERE lh.metric = 'pop_change_pct')      AS pop_change,
           100 - max(lh.pct) FILTER (WHERE lh.metric = 'home_value')          AS home,
           100 - max(lh.pct) FILTER (WHERE lh.metric = 'farmland_value_now')  AS farmland,
           100 - max(lh.pct) FILTER (WHERE lh.metric = 'loss_rate_pct')       AS loss,
           max(lh.pct)       FILTER (WHERE lh.metric = 'small_farms_per_1k')  AS farms,
           max(lh.pct)       FILTER (WHERE lh.metric = 'pct_broadband')       AS broadband,
           max(lh.pct)       FILTER (WHERE lh.metric = 'primary_care_per_100k') AS doctors,
           100 - max(lh.pct) FILTER (WHERE lh.metric = 'property_tax_pct')    AS proptax,   -- lower better
           100 - max(lh.pct) FILTER (WHERE lh.metric = 'pm25')                AS air,       -- lower better
           100 - max(lh.pct) FILTER (WHERE lh.metric = 'drought_pct')         AS drought,   -- lower better
           max(lh.pct)       FILTER (WHERE lh.metric = 'median_income')       AS income,
           max(lh.pct)       FILTER (WHERE lh.metric = 'pct_bachelors')       AS education,
           max(lh.pct)       FILTER (WHERE lh.metric = 'pct_with_children')   AS children,
           100 - max(lh.pct) FILTER (WHERE lh.metric = 'violent_per_100k')    AS violent,   -- lower better
           100 - max(lh.pct) FILTER (WHERE lh.metric = 'property_per_100k')   AS property   -- lower better
    FROM counties c
    LEFT JOIN lh USING (geoid)
    GROUP BY c.geoid
),
s AS (
    SELECT p.geoid,
        -- #1 Solar: winter counts double
        (2 * p.winter + p.annual) / 3                                         AS solar_score,
        -- #2 Growing season
        p.ffd                                                                 AS growing_score,
        -- #3 Rainfall band (inches/year): 100 from 30 to 55
        piecewise(m.precip_in, ARRAY[10, 20, 25, 30, 55, 80, 110], ARRAY[0, 20, 60, 100, 100, 50, 0]) AS rain_score,
        -- #4 Soil: capability class I-III and prime farmland
        (SELECT avg(v) FROM unnest(ARRAY[p.lcc, p.prime]) v)                  AS soil_score,
        -- #5 Terrain: gentle land, plus relief band (m, P10-P90): 100 from 60 to 400
        (SELECT avg(v) FROM unnest(ARRAY[
            p.gentle,
            piecewise(m.relief_m, ARRAY[0, 60, 400, 800, 1500], ARRAY[50, 100, 100, 50, 0])]) v) AS terrain_score,
        -- #6 Rural and private: low density, high rural-urban code
        (SELECT avg(v) FROM unnest(ARRAY[p.density, p.rucc]) v)               AS rural_score,
        -- #7 Town for errands: drive minutes to the nearest 10k+ town; 100 up to 20 min, 0 at 60
        piecewise(m.drive_min_10k, ARRAY[0, 20, 40, 60], ARRAY[100, 100, 50, 0]) AS remote_score,
        -- #8 Low in-migration
        -- #8 In-migration: ideal about steady, -3% to +5% since 2020
        piecewise(m.pop_change_pct, ARRAY[-15, -3, 5, 20], ARRAY[20, 100, 100, 0]) AS migration_score,
        -- #9 Low cost: home value and farmland value
        (SELECT avg(v) FROM unnest(ARRAY[p.home, p.farmland]) v)              AS cost_score,
        -- #10 Natural hazards: building loss rate
        p.loss                                                                AS hazard_score,
        -- #11 Community: small farms per 1,000 residents
        p.farms                                                               AS community_score,
        -- #12 No state income tax
        CASE WHEN m.has_income_tax IS NULL THEN NULL
             WHEN m.has_income_tax THEN 0 ELSE 100 END                        AS tax_score,
        -- M4c criteria (defaults mirror web/scoring.js)
        -- Near a city: drive minutes to the nearest 100k+ urban area; closer is better
        piecewise(m.drive_min_100k, ARRAY[0, 20, 30, 60, 90, 120], ARRAY[100, 100, 85, 40, 10, 0]) AS near_city_score,
        p.broadband                                                           AS internet_score,
        p.doctors                                                             AS healthcare_score,
        p.proptax                                                             AS property_tax_score,
        p.air                                                                 AS air_score,
        CASE WHEN m.water_violation IS NULL THEN NULL
             WHEN m.water_violation > 0 THEN 0 ELSE 100 END                   AS water_score,
        p.drought                                                             AS drought_score,
        -- Low crime: violent counts double. Both parts come from the same agencies.
        (2 * p.violent + p.property) / 3                                      AS crime_score,
        -- Demographics (switched off by default in the browser)
        -- People: neutral 'middle half of counties' ranges
        piecewise(m.median_age, ARRAY[33, 39, 44.5, 51.5], ARRAY[40, 100, 100, 40]) AS age_score,
        piecewise(m.median_income, ARRAY[44000, 56000, 76000, 101000], ARRAY[40, 100, 100, 40]) AS income_score,
        piecewise(m.pct_bachelors, ARRAY[12.5, 17.5, 29.5, 46], ARRAY[40, 100, 100, 40]) AS education_score,
        piecewise(m.pct_with_children, ARRAY[20, 25, 31.5, 38], ARRAY[40, 100, 100, 40]) AS children_score
    FROM p
    JOIN county_metrics m USING (geoid)
)
INSERT INTO county_scores (geoid, solar_score, growing_score, rain_score, soil_score, terrain_score,
                           rural_score, remote_score, migration_score, cost_score, hazard_score,
                           community_score, tax_score,
                           near_city_score, internet_score, healthcare_score, property_tax_score, air_score,
                           water_score, drought_score, age_score, income_score, education_score, children_score,
                           crime_score, n_scores)
SELECT s.geoid, solar_score, growing_score, rain_score, soil_score, terrain_score,
       rural_score, remote_score, migration_score, cost_score, hazard_score, community_score, tax_score,
       near_city_score, internet_score, healthcare_score, property_tax_score, air_score,
       water_score, drought_score, age_score, income_score, education_score, children_score,
       crime_score,
       24 - num_nulls(solar_score, growing_score, rain_score, soil_score, terrain_score, rural_score,
                      remote_score, migration_score, cost_score, hazard_score, community_score, tax_score,
                      near_city_score, internet_score, healthcare_score, property_tax_score, air_score,
                      water_score, drought_score, age_score, income_score, education_score, children_score,
                      crime_score)
FROM s;
