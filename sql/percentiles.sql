-- Percentile rank (0-100, LOW to HIGH) of every percentile-scored raw metric.
--
-- score = share of counties with a lower value, 0-100. Ties get the AVERAGE
-- of the ranks they span:
--     pct = (rank - 1 + (ties - 1) / 2) / (n - 1) * 100
-- Counties with a NULL value are left out of n and get no row.
-- "Lower is better" is NOT applied here: the browser (and sql/scores.sql for
-- the default profile) flips a percentile with 100 - pct when the user says
-- less is better. With average-rank ties, 100 - pct is exactly the percentile
-- of the negated value, so flipping loses nothing.
-- Percentiles are relative to whatever counties are loaded.

TRUNCATE county_pct;

WITH long AS (
    SELECT geoid, m.metric, m.value
    FROM county_metrics,
    LATERAL (VALUES
        ('ghi_winter',          ghi_winter),
        ('ghi_annual',          ghi_annual),
        ('frost_free_days',     frost_free_days),
        ('pct_lcc_1_3',         pct_lcc_1_3),
        ('pct_prime',           pct_prime),
        ('pct_gentle_slope',    pct_gentle_slope),
        ('density_per_sqmi',    density_per_sqmi),
        ('rucc_2023',           rucc_2023),
        ('pop_change_pct',      pop_change_pct),
        ('home_value',          home_value),
        ('farmland_value_acre', farmland_value_acre),
        ('loss_rate_pct',       loss_rate_pct),
        ('small_farms_per_1k',  small_farms_per_1k),
        -- Band metrics too, so users may switch them to "more/less is better".
        ('precip_in',           precip_in),
        ('fmr_2br', fmr_2br),
        ('home_value_now', home_value_now),
        ('pct_pop_water_violation', pct_pop_water_violation),
        ('drive_min_hospital', drive_min_hospital),
        ('pct_bb_100_20', pct_bb_100_20),
        ('pct_fiber', pct_fiber),
        ('pm25_sat', pm25_sat),
        ('farmland_value_now', farmland_value_now),
        ('frost_free_days_area', frost_free_days_area),
        ('precip_in_area', precip_in_area),
        ('july_high_f_area', july_high_f_area),
        ('jan_low_f_area', jan_low_f_area),
        ('july_dewpoint_f_area', july_dewpoint_f_area),
        ('ghi_annual_area', ghi_annual_area),
        ('pm25_sat_area', pm25_sat_area),
        ('unemployment_bls', unemployment_bls),
        ('pct_public_land', pct_public_land),
        ('pct_public_open', pct_public_open),
        ('pct_federal_land', pct_federal_land),
        ('july_high_f', july_high_f),
        ('jan_low_f', jan_low_f),
        ('july_dewpoint_f', july_dewpoint_f),
        ('unemployment_pct', unemployment_pct),
        ('median_rent', median_rent),
        ('miles_to_town',       miles_to_town),
        ('relief_m',            relief_m),
        -- M4c
        ('property_tax_pct',    property_tax_pct),
        ('median_age',          median_age),
        ('median_income',       median_income),
        ('pct_bachelors',       pct_bachelors),
        ('pct_with_children',   pct_with_children),
        ('primary_care_per_100k', primary_care_per_100k),
        ('pct_broadband',       pct_broadband),
        ('pct_water',           pct_water),
        ('pm25',                pm25),
        ('drought_pct',         drought_pct),
        ('violent_per_100k',    violent_per_100k),
        ('property_per_100k',   property_per_100k),
        ('drive_min_50k',       drive_min_50k),
        ('drive_min_100k',      drive_min_100k),
        ('drive_min_250k',      drive_min_250k),
        ('drive_min_400k',      drive_min_400k),
        ('drive_min_1m',        drive_min_1m),
        ('drive_min_2m',        drive_min_2m),
        ('drive_min_5m',        drive_min_5m)
    ) AS m(metric, value)
    WHERE m.value IS NOT NULL
)
INSERT INTO county_pct (geoid, metric, pct)
SELECT geoid, metric,
       (rank() OVER (PARTITION BY metric ORDER BY value) - 1
        + (count(*) OVER (PARTITION BY metric, value) - 1) / 2.0)
       / NULLIF(count(*) OVER (PARTITION BY metric) - 1, 0) * 100
FROM long;
