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

-- Long ("tidy") table of raster averages: one row per county per metric.
-- Python fills it (pipeline/zonal.py); sql/metrics.sql pivots it into columns.
CREATE TABLE IF NOT EXISTS zonal_values (
    geoid   char(5) NOT NULL REFERENCES counties (geoid),
    metric  text    NOT NULL,
    value   double precision,          -- NULL = raster had no data over this county
    PRIMARY KEY (geoid, metric)
);

-- Columns added milestone by milestone. ADD COLUMN IF NOT EXISTS keeps this
-- file safe to re-run on an existing database.
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS precip_in double precision;   -- #3, PRISM
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS ghi_annual double precision;  -- #1, NSRDB kWh/m2/day
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS ghi_winter double precision;  -- #1, Dec-Feb
ALTER TABLE county_metrics ADD COLUMN IF NOT EXISTS frost_free_days double precision;  -- #2, gridMET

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
