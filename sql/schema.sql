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
