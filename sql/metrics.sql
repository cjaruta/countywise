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
           max(value) FILTER (WHERE metric = 'fmr_2br') AS fmr_2br,
           max(value) FILTER (WHERE metric = 'home_value_now') AS home_value_now,
           max(value) FILTER (WHERE metric = 'home_value_src') AS home_value_src,
           max(value) FILTER (WHERE metric = 'pct_pop_water_violation') AS pct_pop_water_violation,
           max(value) FILTER (WHERE metric = 'drive_min_hospital') AS drive_min_hospital,
           max(value) FILTER (WHERE metric = 'pct_bb_100_20') AS pct_bb_100_20,
           max(value) FILTER (WHERE metric = 'pct_fiber') AS pct_fiber,
           max(value) FILTER (WHERE metric = 'pm25_sat') AS pm25_sat,
           max(value) FILTER (WHERE metric = 'frost_free_days_area') AS frost_free_days_area,
           max(value) FILTER (WHERE metric = 'precip_in_area') AS precip_in_area,
           max(value) FILTER (WHERE metric = 'july_high_f_area') AS july_high_f_area,
           max(value) FILTER (WHERE metric = 'jan_low_f_area') AS jan_low_f_area,
           max(value) FILTER (WHERE metric = 'july_dewpoint_f_area') AS july_dewpoint_f_area,
           max(value) FILTER (WHERE metric = 'ghi_annual_area') AS ghi_annual_area,
           max(value) FILTER (WHERE metric = 'pm25_sat_area') AS pm25_sat_area,
           max(value) FILTER (WHERE metric = 'farmland_value_now') AS farmland_value_now,
           max(value) FILTER (WHERE metric = 'unemployment_bls') AS unemployment_bls,
           max(value) FILTER (WHERE metric = 'pct_public_land') AS pct_public_land,
           max(value) FILTER (WHERE metric = 'pct_public_open') AS pct_public_open,
           max(value) FILTER (WHERE metric = 'pct_federal_land') AS pct_federal_land,
           max(value) FILTER (WHERE metric = 'july_high_f') AS july_high_f,
           max(value) FILTER (WHERE metric = 'jan_low_f') AS jan_low_f,
           max(value) FILTER (WHERE metric = 'july_dewpoint_f') AS july_dewpoint_f,
           max(value) FILTER (WHERE metric = 'unemployment_pct') AS unemployment_pct,
           max(value) FILTER (WHERE metric = 'median_rent') AS median_rent,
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
           max(value) FILTER (WHERE metric = 'small_farms')         AS small_farms,
           max(value) FILTER (WHERE metric = 'property_tax_pct') AS property_tax_pct,
           max(value) FILTER (WHERE metric = 'median_age') AS median_age,
           max(value) FILTER (WHERE metric = 'median_income') AS median_income,
           max(value) FILTER (WHERE metric = 'pct_bachelors') AS pct_bachelors,
           max(value) FILTER (WHERE metric = 'pct_with_children') AS pct_with_children,
           max(value) FILTER (WHERE metric = 'pct_white') AS pct_white,
           max(value) FILTER (WHERE metric = 'pct_black') AS pct_black,
           max(value) FILTER (WHERE metric = 'pct_hispanic') AS pct_hispanic,
           max(value) FILTER (WHERE metric = 'pct_asian') AS pct_asian,
           max(value) FILTER (WHERE metric = 'pct_native') AS pct_native,
           max(value) FILTER (WHERE metric = 'primary_care_per_100k') AS primary_care_per_100k,
           max(value) FILTER (WHERE metric = 'pct_broadband') AS pct_broadband,
           max(value) FILTER (WHERE metric = 'pm25') AS pm25,
           max(value) FILTER (WHERE metric = 'water_violation') AS water_violation,
           max(value) FILTER (WHERE metric = 'drought_pct') AS drought_pct,
           max(value) FILTER (WHERE metric = 'violent_per_100k') AS violent_per_100k,
           max(value) FILTER (WHERE metric = 'property_per_100k') AS property_per_100k,
           max(value) FILTER (WHERE metric = 'crime_coverage_pct') AS crime_coverage_pct
    FROM raw_values
    GROUP BY geoid
)
INSERT INTO county_metrics (
    geoid, area_sqmi, land_area_sqmi,
    precip_in, ghi_annual, ghi_winter, frost_free_days,
    july_high_f, jan_low_f, july_dewpoint_f, unemployment_pct, median_rent,
    pct_public_land, pct_public_open, pct_federal_land, fmr_2br, unemployment_bls, home_value_now, home_value_src, pct_pop_water_violation, drive_min_hospital, pct_bb_100_20, pct_fiber, pm25_sat, farmland_value_now, frost_free_days_area, precip_in_area, july_high_f_area, jan_low_f_area, july_dewpoint_f_area, ghi_annual_area, pm25_sat_area,
    pct_lcc_1_3, pct_prime, pct_gentle_slope, relief_m,
    pop_2025, density_per_sqmi, rucc_2023, miles_to_town, nearest_town,
    pop_change_pct, home_value, farmland_value_acre, loss_rate_pct,
    small_farms, small_farms_per_1k, has_income_tax,
    property_tax_pct, median_age, median_income, pct_bachelors, pct_with_children, pct_white, pct_black, pct_hispanic, pct_asian, pct_native, primary_care_per_100k, pct_broadband, pm25, water_violation, drought_pct,
    violent_per_100k, property_per_100k, crime_coverage_pct,
    drive_min_10k, drive_min_50k, drive_min_100k, drive_min_250k, city_10k, city_50k, city_100k, city_250k,
    drive_min_400k, drive_min_1m, drive_min_2m, drive_min_5m, city_400k, city_1m, city_2m, city_5m,
    pct_water, on_ocean, on_great_lake, has_lake, has_river, ocean_name, great_lake_name, lake_name, river_name)
SELECT c.geoid,
       ST_Area(ST_Transform(c.geom, 5070)) / 2589988.11,
       c.aland_m2 / 2589988.11,
       r.precip_in, r.ghi_annual, r.ghi_winter, r.frost_free_days,
       r.july_high_f, r.jan_low_f, r.july_dewpoint_f, r.unemployment_pct, r.median_rent,
       r.pct_public_land, r.pct_public_open, r.pct_federal_land, r.fmr_2br, r.unemployment_bls, r.home_value_now, r.home_value_src, r.pct_pop_water_violation, r.drive_min_hospital, r.pct_bb_100_20, r.pct_fiber, r.pm25_sat, r.farmland_value_now, r.frost_free_days_area, r.precip_in_area, r.july_high_f_area, r.jan_low_f_area, r.july_dewpoint_f_area, r.ghi_annual_area, r.pm25_sat_area,
       r.pct_lcc_1_3, r.pct_prime, r.pct_gentle_slope, r.relief_m,
       r.pop_2025,
       -- People per square mile of LAND (lakes don't hold houses)
       r.pop_2025 / NULLIF(c.aland_m2 / 2589988.11, 0),
       r.rucc_2023,
       t.miles, t.town_name,
       r.pop_change_pct, r.home_value, r.farmland_value_acre, r.loss_rate_pct,
       r.small_farms,
       r.small_farms / NULLIF(r.pop_2025, 0) * 1000,
       s.has_income_tax,
       r.property_tax_pct, r.median_age, r.median_income, r.pct_bachelors, r.pct_with_children, r.pct_white, r.pct_black, r.pct_hispanic, r.pct_asian, r.pct_native, r.primary_care_per_100k, r.pct_broadband, r.pm25, r.water_violation, r.drought_pct,
       r.violent_per_100k, r.property_per_100k, r.crime_coverage_pct,
       d10.minutes, d50.minutes, d100.minutes, d250.minutes, d10.town_name, d50.town_name, d100.town_name, d250.town_name,
       d400.minutes, d1m.minutes, d2m.minutes, d5m.minutes, d400.town_name, d1m.town_name, d2m.town_name, d5m.town_name,
       -- Water: AWATER includes bays and the county's share of the Great Lakes/ocean inside its legal line.
       100.0 * c.awater_m2 / NULLIF(c.aland_m2 + c.awater_m2, 0),
       w.ocean_name IS NOT NULL, w.great_lake_name IS NOT NULL, w.lake_name IS NOT NULL, w.river_name IS NOT NULL,
       w.ocean_name, w.great_lake_name, w.lake_name, w.river_name
FROM counties c
LEFT JOIN r ON r.geoid = c.geoid
-- Drive times (OpenRouteService), one row per county per city-size class
LEFT JOIN county_drive d10  ON d10.geoid  = c.geoid AND d10.size_class  = '10k'
LEFT JOIN county_drive d50  ON d50.geoid  = c.geoid AND d50.size_class  = '50k'
LEFT JOIN county_drive d100 ON d100.geoid = c.geoid AND d100.size_class = '100k'
LEFT JOIN county_drive d250 ON d250.geoid = c.geoid AND d250.size_class = '250k'
LEFT JOIN county_drive d400 ON d400.geoid = c.geoid AND d400.size_class = '400k'   -- bigger cities
LEFT JOIN county_drive d1m  ON d1m.geoid  = c.geoid AND d1m.size_class  = '1m'     -- 900k+ (major metros)
LEFT JOIN county_drive d2m  ON d2m.geoid  = c.geoid AND d2m.size_class  = '2m'
LEFT JOIN county_drive d5m  ON d5m.geoid  = c.geoid AND d5m.size_class  = '5m'

LEFT JOIN county_remoteness t ON t.geoid = c.geoid
LEFT JOIN county_water w ON w.geoid = c.geoid
LEFT JOIN state_income_tax s ON s.state_abbr = c.state_abbr;
