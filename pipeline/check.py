"""Sanity checks on real outputs (run by `make check`).

We check the data itself (counts, nulls, ranges, known counties) instead of
writing unit tests. Each milestone adds checks here.
Checks only cover states that are actually loaded, so they work for a TN-only
run and for the full country.
"""

import json
import sys
from pathlib import Path

from sqlalchemy import text

from pipeline.db import get_engine
from pipeline.export import OUT_PATH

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
    # Our geometric area should roughly match the Census's own land+water figure.
    worst = scalar(conn, """
        SELECT max(abs(m.area_sqmi * 2589988.11 / (c.aland_m2 + c.awater_m2) - 1))
        FROM counties c JOIN county_metrics m USING (geoid)""")
    ok(worst is not None and worst < 0.10,
       f"geometric area within 10% of Census land+water (worst {worst:.1%})")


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
