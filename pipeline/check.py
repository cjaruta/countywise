"""Sanity checks on real outputs (run by `make check`).

We check the data itself (counts, nulls, ranges, known counties) instead of
writing unit tests. Each milestone adds checks here.
Checks only cover states that are actually loaded, so they work for a TN-only
run and for the full country.
"""

import json
import sys
from pathlib import Path

import numpy as np
import rasterio
from sqlalchemy import text

from pipeline.db import get_engine
from pipeline.export import OUT_PATH
from pipeline.sources import gridmet, nsrdb

# Known county counts per state (2025 Census). Add states as milestones add them.
EXPECTED_COUNTIES = {"TN": 95, "ME": 16, "WA": 39, "PA": 67, "NH": 10, "OH": 88}

failures: list[str] = []


def ok(cond: bool, msg: str) -> None:
    """Print one check result and remember failures so we can exit non-zero."""
    print(f"[{'ok' if cond else 'FAIL'}] {msg}")
    if not cond:
        failures.append(msg)


def scalar(conn, sql: str):
    """Run a query that returns one value."""
    return conn.execute(text(sql)).scalar()


def check_database(conn) -> None:
    """Confirm we can connect and that PostGIS is installed."""
    pg = scalar(conn, "SHOW server_version").split()[0]
    postgis = scalar(conn, "SELECT postgis_lib_version()")
    ok(True, f"connected to PostgreSQL {pg}, PostGIS {postgis}")


def check_counties(conn) -> None:
    """Counts per state, key format, and geometry health."""
    rows = conn.execute(text(
        "SELECT state_abbr, count(*) FROM counties GROUP BY 1 ORDER BY 1")).all()
    ok(len(rows) > 0, f"counties table has data ({sum(n for _, n in rows)} rows)")
    for state, n in rows:
        if state in EXPECTED_COUNTIES:
            ok(n == EXPECTED_COUNTIES[state], f"{state}: {n} counties (expected {EXPECTED_COUNTIES[state]})")
    ok(scalar(conn, "SELECT count(*) FROM counties WHERE geoid !~ '^[0-9]{5}$' "
                    "OR left(geoid, 2) <> statefp") == 0,
       "every geoid is 5 digits and starts with its state FIPS")
    ok(scalar(conn, "SELECT count(*) FROM counties WHERE geom IS NULL OR ST_IsEmpty(geom)") == 0,
       "no null or empty geometries")
    bad = scalar(conn, "SELECT count(*) FROM counties WHERE NOT ST_IsValid(geom)")
    ok(bad == 0, f"all geometries valid ({bad} invalid)")


def check_metrics(conn) -> None:
    """Every county has metrics, in plausible ranges."""
    missing = scalar(conn, "SELECT count(*) FROM counties c LEFT JOIN county_metrics m "
                           "USING (geoid) WHERE m.land_area_sqmi IS NULL OR m.area_sqmi IS NULL")
    ok(missing == 0, f"every county has area metrics ({missing} missing)")
    lo, hi = conn.execute(text(
        "SELECT min(land_area_sqmi), max(land_area_sqmi) FROM county_metrics")).one()
    # Smallest CONUS county-equivalents (VA independent cities) are ~2 sq mi;
    # the largest (San Bernardino, CA) is ~20,100.
    ok(lo is not None and 1 <= lo and hi <= 21000,
       f"area range plausible: {lo:.0f} to {hi:.0f} sq mi")
    # Our geometric area must fall between Census land-only area and land+water.
    # The cartographic file keeps inland lakes but clips ocean and Great Lakes
    # water, so coastal counties land near ALAND and inland ones near ALAND+AWATER.
    bad = conn.execute(text("""
        SELECT c.full_name || ', ' || c.state_abbr
        FROM counties c JOIN county_metrics m USING (geoid)
        WHERE m.area_sqmi * 2589988.11 < 0.97 * c.aland_m2
           OR m.area_sqmi * 2589988.11 > 1.03 * (c.aland_m2 + c.awater_m2)""")).scalars().all()
    ok(not bad, f"geometric area between Census land and land+water ({len(bad)} outside: {bad[:5]})")


# Plausible ranges for raw metrics across CONUS (min, max).
RANGES = {
    "precip_in": (3, 200),          # Death Valley ~2 in at a point; Olympics ~140 in county mean
    "ghi_annual": (3, 6.5),         # kWh/m2/day
    "ghi_winter": (0.8, 4.5),
    "frost_free_days": (30, 366),
}


def check_climate(conn) -> None:
    """M2 metrics: present, in range, and every sub-score in 0-100."""
    for col, (lo, hi) in RANGES.items():
        n_null, vmin, vmax = conn.execute(text(
            f"SELECT count(*) FILTER (WHERE {col} IS NULL), min({col}), max({col}) FROM county_metrics")).one()
        ok(n_null == 0, f"{col}: no nulls ({n_null} null)")
        if vmin is not None:
            ok(lo <= vmin and vmax <= hi, f"{col} range {vmin:.2f} to {vmax:.2f} within [{lo}, {hi}]")
    for col in ("solar_score", "growing_score", "rain_score"):
        n_null, vmin, vmax = conn.execute(text(
            f"SELECT count(*) FILTER (WHERE {col} IS NULL), min({col}), max({col}) FROM county_scores")).one()
        ok(n_null == 0 and vmin is not None and 0 <= vmin and vmax <= 100,
           f"{col}: no nulls, range {vmin:.0f} to {vmax:.0f}")
    n_scores = scalar(conn, "SELECT count(*) FROM county_scores")
    n_counties = scalar(conn, "SELECT count(*) FROM counties")
    ok(n_scores == n_counties, f"county_scores has a row per county ({n_scores}/{n_counties})")


def check_frost_vs_noaa(conn) -> None:
    """Compare our national frost-free grid with NOAA station medians (the answer key).

    A station is a point (often in a valley or town); a grid cell averages 4 km
    of terrain, so some scatter is expected. We bound the median error and bias.
    """
    if not gridmet.OUT.exists():
        ok(False, f"{gridmet.OUT} exists")
        return
    rows = conn.execute(text(
        "SELECT ST_X(geom), ST_Y(geom), gsl_days FROM noaa_frost_stations")).all()
    if not rows:
        ok(False, "noaa_frost_stations has rows")
        return
    with rasterio.open(gridmet.OUT) as src:
        grid = np.array([v[0] for v in src.sample([(x, y) for x, y, _ in rows])], dtype=float)
    noaa = np.array([r[2] for r in rows], dtype=float)
    keep = ~np.isnan(grid)
    err = grid[keep] - noaa[keep]
    mae, bias = np.median(np.abs(err)), np.median(err)
    within = np.mean(np.abs(err) <= 21) * 100
    ok(mae <= 15 and abs(bias) <= 10,
       f"frost-free days vs {keep.sum()} NOAA stations: median abs error {mae:.0f} days, "
       f"median bias {bias:+.0f}, {within:.0f}% within 3 weeks")


def check_solar_vs_power(conn) -> None:
    """Annual GHI should be within 15% of NASA POWER at the cached spot points."""
    for geoid in nsrdb.SPOT_POINTS:
        ours = scalar(conn, f"SELECT ghi_annual FROM county_metrics WHERE geoid = '{geoid}'")
        power = nsrdb.power_annual_ghi(geoid)
        if ours is None or power is None:
            continue  # county not loaded in this run
        name = scalar(conn, f"SELECT full_name || ', ' || state_abbr FROM counties WHERE geoid = '{geoid}'")
        ok(abs(ours / power - 1) <= 0.15,
           f"{name} annual GHI {ours:.2f} vs NASA POWER {power:.2f} ({ours / power - 1:+.0%})")


def check_spec_spots(conn) -> None:
    """SPEC spot checks. Each runs only when the counties it needs are loaded."""
    def score(geoid, col):
        return scalar(conn, f"SELECT {col} FROM county_scores WHERE geoid = '{geoid}'")

    for geoid in ("47155", "23029"):  # Sevier TN, Washington ME: no null scores
        if scalar(conn, f"SELECT count(*) FROM counties WHERE geoid = '{geoid}'"):
            nulls = scalar(conn, f"SELECT num_nulls(solar_score, growing_score, rain_score) "
                                 f"FROM county_scores WHERE geoid = '{geoid}'")
            ok(nulls == 0, f"spot: {geoid} has no null scores")
    rain = score("04013", "rain_score")  # Maricopa AZ: desert
    if rain is not None:
        ok(rain < 30, f"spot: Maricopa AZ rain score is low ({rain:.0f})")
    me, tn = score("23003", "growing_score"), score("47155", "growing_score")  # Aroostook ME vs Sevier TN
    if me is not None and tn is not None:
        ok(me < tn, f"spot: Aroostook ME growing score {me:.0f} < Sevier TN {tn:.0f}")


def check_export(conn) -> None:
    """The web file exists and matches the database."""
    if not OUT_PATH.exists():
        ok(False, f"{OUT_PATH} exists")
        return
    data = json.loads(Path(OUT_PATH).read_text())
    feats = data["features"]
    states = {f["properties"]["state_abbr"] for f in feats}
    db_n = conn.execute(text("SELECT count(*) FROM counties WHERE state_abbr = ANY(:s)"),
                        {"s": sorted(states)}).scalar()
    ok(len(feats) == db_n and len(feats) > 0,
       f"{OUT_PATH}: {len(feats)} features ({db_n} in database for exported states)")
    ok(all(f["geometry"] and f["properties"].get("land_area_sqmi") is not None for f in feats),
       "every exported feature has geometry and land_area_sqmi")


def main() -> int:
    """Run every check; exit non-zero if any failed."""
    try:
        with get_engine().connect() as conn:
            check_database(conn)
            check_counties(conn)
            check_metrics(conn)
            check_climate(conn)
            check_frost_vs_noaa(conn)
            check_solar_vs_power(conn)
            check_spec_spots(conn)
            check_export(conn)
    except Exception as exc:  # report any failure plainly, then fail the make target
        print(f"[FAIL] {exc}")
        print("Is the database running and loaded? Try `make db-up` then `make pipeline`.")
        return 1
    if failures:
        print(f"{len(failures)} check(s) failed.")
        return 1
    print("All checks passed.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
