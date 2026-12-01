-- Core tables. Safe to run repeatedly (IF NOT EXISTS).

-- One row per county. geoid is the 5-digit FIPS code (2-digit state + 3-digit county)
-- and is the shared key every data source joins on.
CREATE TABLE IF NOT EXISTS counties (
    geoid       char(5) PRIMARY KEY,
    statefp     char(2) NOT NULL,
    state_abbr  char(2) NOT NULL,
    name        text    NOT NULL,   -- e.g. "Sevier"
    full_name   text    NOT NULL,   -- e.g. "Sevier County", "Orleans Parish", "Richmond city"
    aland_m2    bigint,             -- Census land area, square meters
    awater_m2   bigint,             -- Census water area, square meters
    geom        geometry(MultiPolygon, 4326) NOT NULL
);

-- A GiST index lets PostGIS find "which counties touch this point/box" without
-- scanning every polygon. Later steps (zonal stats, nearest town) rely on it.
CREATE INDEX IF NOT EXISTS counties_geom_idx ON counties USING gist (geom);
CREATE INDEX IF NOT EXISTS counties_statefp_idx ON counties (statefp);

-- One row per county, one column per raw metric. Sub-scores get added in M2.
CREATE TABLE IF NOT EXISTS county_metrics (
    geoid           char(5) PRIMARY KEY REFERENCES counties (geoid),
    area_sqmi       double precision,   -- total area incl. inland water, from geometry
    land_area_sqmi  double precision    -- land only, from Census ALAND
);

-- Long ("tidy") table of raw values from every source: one row per county per
-- metric. Python fills it (pipeline/values.py); sql/metrics.sql pivots it.
CREATE TABLE IF NOT EXISTS raw_values (
    geoid   char(5) NOT NULL REFERENCES counties (geoid),
    metric  text    NOT NULL,
    value   double precision,          -- NULL = source has no data for this county
    PRIMARY KEY (geoid, metric)
);

-- Columns added milestone by milestone. ADD COLUMN IF NOT EXISTS keeps this
-- file safe to re-run on an existing database.
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS precip_in double precision;   -- #3, PRISM
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS unemployment_bls double precision;   -- BLS LAUS 2025 annual average
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS home_value_now double precision;   -- Zillow ZHVI or ACS x FHFA
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS home_value_src double precision;   -- 1 Zillow, 2 ACS x county FHFA, 3 ACS x state FHFA
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS pct_pop_water_violation double precision;   -- EPA SDWIS 2023-2025
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS drive_min_hospital double precision;   -- ORS to nearest acute/critical access hospital
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS pct_bb_100_20 double precision;   -- FCC BDC June 2026
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS pct_fiber double precision;
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS pm25_sat double precision;   -- WashU SatPM2.5 V6.GL.03, 2022-2024
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS farmland_value_now double precision;   -- 2022 x NASS state growth
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS frost_free_days_area double precision;   -- whole-county mean
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS precip_in_area double precision;   -- whole-county mean
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS july_high_f_area double precision;   -- whole-county mean
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS jan_low_f_area double precision;   -- whole-county mean
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS july_dewpoint_f_area double precision;   -- whole-county mean
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS ghi_annual_area double precision;   -- whole-county mean
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS pm25_sat_area double precision;   -- whole-county mean
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS fmr_2br double precision;   -- HUD FY2026 2-bedroom Fair Market Rent
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS pct_public_land double precision;   -- PAD-US 4.1 (% of county)
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS pct_public_open double precision;   -- PAD-US 4.1 (% of county)
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS pct_federal_land double precision;   -- PAD-US 4.1 (% of county)
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS july_high_f double precision;   -- PRISM July average high, F
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS jan_low_f double precision;   -- PRISM January average low, F
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS july_dewpoint_f double precision;   -- PRISM July average dew point, F
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS unemployment_pct double precision;   -- ACS B23025
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS median_rent double precision;   -- ACS B25064, $/month
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS ghi_annual double precision;  -- #1, NSRDB kWh/m2/day
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS ghi_winter double precision;  -- #1, Dec-Feb
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS frost_free_days double precision;  -- #2, gridMET
-- M3
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS pct_lcc_1_3 double precision;         -- #4 % land-capability class I-III
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS pct_prime double precision;           -- #4 % prime farmland
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS pct_gentle_slope double precision;    -- #5 % land under 15% slope
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS relief_m double precision;            -- #5 elevation P90 - P10
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS pop_2025 double precision;            -- #6/#11 population
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS density_per_sqmi double precision;    -- #6
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS rucc_2023 double precision;           -- #6 1 (metro) .. 9 (rural)
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS miles_to_town double precision;       -- #7
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS nearest_town text;                    -- #7
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS pop_change_pct double precision;      -- #8
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS home_value double precision;          -- #9 median, dollars
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS farmland_value_acre double precision; -- #9 dollars per acre
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS loss_rate_pct double precision;       -- #10 % of building value per year
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS small_farms double precision;         -- #11 farms 1-179 acres
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS small_farms_per_1k double precision;  -- #11
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS has_income_tax boolean;               -- #12
-- M4c: new criteria, demographics, info layers, drive times (minutes)
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS property_tax_pct double precision;
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS median_age double precision;
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS median_income double precision;
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS pct_bachelors double precision;
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS pct_with_children double precision;
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS pct_white double precision;
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS pct_black double precision;
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS pct_hispanic double precision;
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS pct_asian double precision;
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS pct_native double precision;
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS primary_care_per_100k double precision;
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS pct_broadband double precision;
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS pm25 double precision;
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS water_violation double precision;
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS drought_pct double precision;
-- Crime (FBI Return A)
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS violent_per_100k double precision;
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS property_per_100k double precision;
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS crime_coverage_pct double precision;
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS drive_min_10k double precision;
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS drive_min_50k double precision;
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS drive_min_100k double precision;
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS drive_min_250k double precision;
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS drive_min_400k double precision;
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS drive_min_1m double precision;
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS drive_min_2m double precision;
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS drive_min_5m double precision;
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS city_10k text;
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS city_50k text;
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS city_100k text;
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS city_250k text;
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS city_400k text;
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS city_1m text;
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS city_2m text;
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS city_5m text;
-- Water & landscape (sql/water.sql)
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS pct_water double precision;   -- Census AWATER share of total area
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS on_ocean boolean;
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS on_great_lake boolean;
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS has_lake boolean;
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS has_river boolean;
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS ocean_name text;
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS great_lake_name text;
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS lake_name text;
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS river_name text;

-- NOAA station normals, used only to validate our frost-free days grid.
CREATE TABLE IF NOT EXISTS noaa_frost_stations (
    station_id  text PRIMARY KEY,
    name        text,
    gsl_days    double precision NOT NULL,  -- median days between 32 F freezes
    geom        geometry(Point, 4326) NOT NULL
);

-- 0-100 sub-scores, one column per criterion. Kept separate from raw metrics
-- so it is obvious which numbers are measurements and which are judgments.
CREATE TABLE IF NOT EXISTS county_scores (
    geoid          char(5) PRIMARY KEY REFERENCES counties (geoid),
    solar_score    double precision,   -- #1
    growing_score  double precision,   -- #2
    rain_score     double precision    -- #3
);
ALTER TABLE county_scores ADD COLUMN IF NOT EXISTS soil_score double precision;       -- #4
ALTER TABLE county_scores ADD COLUMN IF NOT EXISTS terrain_score double precision;    -- #5
ALTER TABLE county_scores ADD COLUMN IF NOT EXISTS rural_score double precision;      -- #6
ALTER TABLE county_scores ADD COLUMN IF NOT EXISTS remote_score double precision;     -- #7
ALTER TABLE county_scores ADD COLUMN IF NOT EXISTS migration_score double precision;  -- #8
ALTER TABLE county_scores ADD COLUMN IF NOT EXISTS cost_score double precision;       -- #9
ALTER TABLE county_scores ADD COLUMN IF NOT EXISTS hazard_score double precision;     -- #10
ALTER TABLE county_scores ADD COLUMN IF NOT EXISTS community_score double precision;  -- #11
ALTER TABLE county_scores ADD COLUMN IF NOT EXISTS tax_score double precision;        -- #12
ALTER TABLE county_scores ADD COLUMN IF NOT EXISTS n_scores int;                      -- how many sub-scores exist
ALTER TABLE county_scores ADD COLUMN IF NOT EXISTS near_city_score double precision;
ALTER TABLE county_scores ADD COLUMN IF NOT EXISTS internet_score double precision;
ALTER TABLE county_scores ADD COLUMN IF NOT EXISTS healthcare_score double precision;
ALTER TABLE county_scores ADD COLUMN IF NOT EXISTS property_tax_score double precision;
ALTER TABLE county_scores ADD COLUMN IF NOT EXISTS air_score double precision;
ALTER TABLE county_scores ADD COLUMN IF NOT EXISTS water_score double precision;
ALTER TABLE county_scores ADD COLUMN IF NOT EXISTS drought_score double precision;
ALTER TABLE county_scores ADD COLUMN IF NOT EXISTS age_score double precision;
ALTER TABLE county_scores ADD COLUMN IF NOT EXISTS income_score double precision;
ALTER TABLE county_scores ADD COLUMN IF NOT EXISTS education_score double precision;
ALTER TABLE county_scores ADD COLUMN IF NOT EXISTS children_score double precision;
ALTER TABLE county_scores ADD COLUMN IF NOT EXISTS crime_score double precision;

-- Criterion 7: nearest town of 10,000+ for each county (filled by sql/remoteness.sql).
CREATE TABLE IF NOT EXISTS county_remoteness (
    geoid      char(5) PRIMARY KEY REFERENCES counties (geoid),
    town_name  text,
    miles      double precision
);

-- Values as published by sources that still use Connecticut's 8 old county
-- codes (NASS, SSURGO). sql/ct_crosswalk.sql moves them into raw_values,
-- remapping Connecticut onto its planning regions by area.
CREATE TABLE IF NOT EXISTS source_values (
    geoid   char(5) NOT NULL,
    metric  text    NOT NULL,
    value   double precision,
    PRIMARY KEY (geoid, metric)
);

-- Percentile rank (0-100, low to high) per county per metric (sql/percentiles.sql).
CREATE TABLE IF NOT EXISTS county_pct (
    geoid   char(5) NOT NULL REFERENCES counties (geoid),
    metric  text    NOT NULL,
    pct     double precision NOT NULL,
    PRIMARY KEY (geoid, metric)
);

-- Drive time (minutes) from each county's start point to the nearest urban
-- area of each size class, from OpenRouteService (pipeline/sources/drivetime.py).
CREATE TABLE IF NOT EXISTS county_drive (
    geoid       char(5) NOT NULL REFERENCES counties (geoid),
    size_class  text    NOT NULL,          -- '10k', '50k', '100k', '250k', '400k', '1m' (900k+), '2m', '5m'
    minutes     double precision NOT NULL,
    town_name   text,
    PRIMARY KEY (geoid, size_class)
);
