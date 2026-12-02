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
from pipeline.export import METRICS_PATH, OUT_PATH, SCORES as EXPORT_SCORES, SHAPES_PATH
from pipeline.sources import gridmet, nsrdb, wiki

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


# Plausible CONUS ranges for raw metrics: (min, max, max share of counties allowed to be NULL).
# NULL shares reflect known gaps: SSURGO survey coverage, NASS suppression and
# Virginia's independent cities (no Census of Agriculture data).
RANGES = {
    "precip_in": (2, 200, 0),
    # county means, so milder than point records. July high: Pacific coast ~60 F to desert ~110 F.
    "july_high_f": (55, 115, 0), "jan_low_f": (-15, 65, 0), "july_dewpoint_f": (25, 80, 0),
    "pct_public_land": (0, 100, 0), "pct_public_open": (0, 100, 0), "pct_federal_land": (0, 100, 0),
    "fmr_2br": (500, 5000, 0.002),   # HUD 2-bedroom FMR, $/month
    "home_value_now": (30000, 5000000, 0.002),   # Zillow ZHVI (Nantucket ~$3.3M; ACS caps values) or ACS x FHFA
    "unemployment_bls": (0, 35, 1.0),   # may be empty until BLS_API_KEY is set (see check_bls)
    "unemployment_pct": (0, 35, 0.002), "median_rent": (200, 3500, 0.01),   # a few tiny counties report ~$260          # Death Valley ~2 in at a point; Olympics ~140 in county mean
    "ghi_annual": (3, 6.5, 0),         # kWh/m2/day
    "ghi_winter": (0.8, 4.5, 0),
    "frost_free_days": (30, 366, 0),
    "pct_lcc_1_3": (0, 100, 0.002),    # gaps in SSURGO's acreage table are filled by sampling
    "pct_prime": (0, 100, 0.002),
    "pct_gentle_slope": (0, 100, 0),
    "relief_m": (0, 3000, 0),
    "density_per_sqmi": (0, 75000, 0),  # Manhattan ~74k
    "rucc_2023": (1, 9, 0),
    "miles_to_town": (0, 250, 0),
    "pop_change_pct": (-40, 60, 0),
    "home_value": (20000, 3_000_000, 0.01),
    "farmland_value_acre": (100, 5_000_000, 0.05),  # Staten Island, NY: $2.55M/acre (real, tiny farms)
    "loss_rate_pct": (0, 5, 0),
    "small_farms_per_1k": (0, 500, 0.05),
    # M4c (null shares: CHR suppresses some small counties)
    "property_tax_pct": (0, 5, 0.01),
    "median_age": (18, 90, 0.001),        # Loving County, TX (pop. 52): 86.2 +/- 17 in ACS
    "median_income": (15000, 250000, 0.001),
    "pct_bachelors": (0, 100, 0),
    "pct_with_children": (0, 100, 0),
    "pct_white": (0, 100, 0), "pct_black": (0, 100, 0), "pct_hispanic": (0, 100, 0),
    "pct_asian": (0, 100, 0), "pct_native": (0, 100, 0),
    "primary_care_per_100k": (0, 1500, 0.07),
    "pct_broadband": (20, 100, 0.01),
    "pm25": (0, 50, 0.03),
    "pm25_sat": (1, 40, 0.01),
    "farmland_value_now": (100, 6_000_000, 0.05),   # same coverage as farmland_value_acre   # satellite 2022-2024 mean
    "water_violation": (0, 1, 0.03),
    "pct_pop_water_violation": (0, 100, 0.01),
    "pct_bb_100_20": (0, 100, 0.01),   # FCC; 0 = no wired or fixed wireless 100/20 anywhere
    "pct_fiber": (0, 100, 0.01),
    "drive_min_hospital": (0, 240, 0.01),   # minutes; the most remote counties are 2-3 hours out   # a few counties have no community water system (all wells)
    "drought_pct": (0, 100, 0.001),   # DC has no Drought Monitor row
    # Crime: null where reporting agencies cover < 50% of the county. Loving County, TX
    # (pop. 52) has the top property rate.
    "violent_per_100k": (0, 2500, 0.20),
    "property_per_100k": (0, 40000, 0.20),
    "crime_coverage_pct": (0, 100, 0.03),
    "pct_water": (0, 100, 0),
}
# Drive times arrive from OpenRouteService over one or more days; check them
# only once any exist (see check_drive).
DRIVE = ["drive_min_10k", "drive_min_50k", "drive_min_100k", "drive_min_250k",
         "drive_min_400k", "drive_min_1m", "drive_min_2m", "drive_min_5m"]
SCORES = ["solar_score", "growing_score", "rain_score", "soil_score", "terrain_score", "rural_score",
          "remote_score", "migration_score", "cost_score", "hazard_score", "community_score", "tax_score"]
NEW_SCORES = ["internet_score", "healthcare_score", "property_tax_score", "air_score", "water_score",
              "drought_score", "age_score", "income_score", "education_score", "children_score", "crime_score"]


def check_metric_ranges(conn) -> None:
    """Every raw metric is present (within its known gap) and in a plausible range."""
    total = scalar(conn, "SELECT count(*) FROM county_metrics")
    for col, (lo, hi, max_null) in RANGES.items():
        n_null, vmin, vmax = conn.execute(text(
            f"SELECT count(*) FILTER (WHERE {col} IS NULL), min({col}), max({col}) FROM county_metrics")).one()
        ok(n_null <= max_null * total, f"{col}: {n_null} null (allowed {max_null:.0%})")
        if vmin is not None:
            ok(lo <= vmin and vmax <= hi, f"{col} range {vmin:.4g} to {vmax:.4g} within [{lo}, {hi}]")


def check_scores(conn) -> None:
    """Every sub-score in 0-100, one row per county, and enough of them for a total."""
    for col in SCORES + NEW_SCORES:
        vmin, vmax = conn.execute(text(f"SELECT min({col}), max({col}) FROM county_scores")).one()
        ok(vmin is not None and 0 <= vmin and vmax <= 100, f"{col} within 0-100 ({vmin:.0f} to {vmax:.0f})")
    n_scores = scalar(conn, "SELECT count(*) FROM county_scores")
    n_counties = scalar(conn, "SELECT count(*) FROM counties")
    ok(n_scores == n_counties, f"county_scores has a row per county ({n_scores}/{n_counties})")
    short = conn.execute(text("SELECT geoid FROM county_scores WHERE n_scores < 15")).scalars().all()
    ok(len(short) <= 0.01 * n_counties, f"counties with fewer than 15 of 24 sub-scores: {len(short)} {short[:5]}")


def check_drive(conn) -> None:
    """Drive times (once any exist): plausible minutes, and bigger cities are never closer."""
    n = scalar(conn, "SELECT count(*) FROM county_drive")
    if not n:
        print("[skip] no drive times yet (run the drivetime stage; ORS quota allows ~1 country per day)")
        return
    small = "size_class IN ('10k', '50k', '100k', '250k')"
    lo, hi = conn.execute(text(f"SELECT min(minutes), max(minutes) FROM county_drive WHERE {small}")).one()
    ok(0 <= lo and hi <= 900, f"drive minutes to towns and cities within 0-900 ({lo:.0f} to {hi:.0f})")
    # Big metros can be a day's drive away (northern Montana to the nearest 5M+ metro is ~23 h).
    lo, hi, nbig = conn.execute(text(f"SELECT min(minutes), max(minutes), count(*) FROM county_drive WHERE NOT {small}")).one()
    ok(nbig > 0 and 0 <= lo and hi <= 1800, f"drive minutes to 400k+ to 5M+ metros within 0-1800 ({lo:.0f} to {hi:.0f}, {nbig} rows)")
    bad = scalar(conn, """SELECT count(*) FROM county_metrics
        WHERE drive_min_5m < drive_min_2m - 0.01 OR drive_min_2m < drive_min_1m - 0.01
           OR drive_min_1m < drive_min_400k - 0.01 OR drive_min_400k < drive_min_250k - 0.01
           OR drive_min_250k < drive_min_100k - 0.01 OR drive_min_100k < drive_min_50k - 0.01
           OR drive_min_50k < drive_min_10k - 0.01""")
    ok(bad == 0, f"nearest bigger city is never closer than a smaller one ({bad} violations)")


def check_ct_crosswalk(conn) -> None:
    """If Connecticut is loaded, the area crosswalk must preserve its farm count."""
    if not scalar(conn, "SELECT count(*) FROM counties WHERE statefp = '09'"):
        return
    old = scalar(conn, "SELECT sum(value) FROM source_values WHERE geoid LIKE '09%' AND metric = 'small_farms'")
    new = scalar(conn, "SELECT sum(value) FROM raw_values WHERE geoid LIKE '09%' AND metric = 'small_farms'")
    ok(old and new and abs(new / old - 1) < 0.01, f"CT crosswalk preserves small farms ({old:.0f} -> {new:.0f})")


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


def check_prism_vs_noaa(conn) -> None:
    """PRISM rain and temperature vs NOAA station normals.

    PRISM is fitted to these stations, so close agreement is expected: this guards our
    own handling (unit conversion, the right month, the right file), not PRISM itself.
    Medians, because a station on a hilltop or in a valley can differ from its 800 m cell.
    """
    from pipeline.sources import prism
    if not conn.execute(text("SELECT to_regclass('noaa_climate_stations')")).scalar():
        print("[skip] noaa_climate_stations not loaded (make pipeline STATES=ALL ONLY=noaa)")
        return
    tests = [  # column, PRISM metric, convert raster value to station units, label, max median abs error, max |bias|
        ("ann_prcp_in", "precip_in", lambda v: v / prism.MM_PER_INCH, "annual precipitation (in)", None, None),
        ("jul_tmax_f", "july_high_f", lambda v: v * 9 / 5 + 32, "July mean high (F)", 2.0, 1.5),
        ("jan_tmin_f", "jan_low_f", lambda v: v * 9 / 5 + 32, "January mean low (F)", 2.5, 1.5),
    ]
    for col, metric, conv, label, max_mae, max_bias in tests:
        rows = conn.execute(text(f"SELECT ST_X(geom), ST_Y(geom), {col} FROM noaa_climate_stations WHERE {col} IS NOT NULL")).all()
        with rasterio.open(prism._raster(*prism.NORMALS[metric])) as src:
            raw = np.array([v[0] for v in src.sample([(x, y) for x, y, _ in rows])], dtype=float)
            if src.nodata is not None:
                raw[raw == src.nodata] = np.nan
        grid, noaa = conv(raw), np.array([r[2] for r in rows], dtype=float)
        keep = ~np.isnan(grid) & (raw > -9000)
        err = grid[keep] - noaa[keep]
        if col == "ann_prcp_in":   # rain varies by orders of magnitude: compare in percent
            rel = err / np.maximum(noaa[keep], 1) * 100
            mae, bias = np.median(np.abs(rel)), np.median(rel)
            ok(mae <= 8 and abs(bias) <= 4, f"PRISM {label} vs {keep.sum()} NOAA stations: "
               f"median abs error {mae:.1f}%, median bias {bias:+.1f}%")
        else:
            mae, bias = np.median(np.abs(err)), np.median(err)
            ok(mae <= max_mae and abs(bias) <= max_bias, f"PRISM {label} vs {keep.sum()} NOAA stations: "
               f"median abs error {mae:.1f}, median bias {bias:+.1f}")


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
            nulls = scalar(conn, f"SELECT num_nulls({', '.join(SCORES)}) "
                                 f"FROM county_scores WHERE geoid = '{geoid}'")
            ok(nulls == 0, f"spot: {geoid} has no null scores")
    rain = score("04013", "rain_score")  # Maricopa AZ: desert
    if rain is not None:
        ok(rain < 30, f"spot: Maricopa AZ rain score is low ({rain:.0f})")
    rural = score("06037", "rural_score")  # Los Angeles CA
    if rural is not None:
        ok(rural < 10, f"spot: Los Angeles CA rural score is very low ({rural:.0f})")
    me, tn = score("23003", "growing_score"), score("47155", "growing_score")  # Aroostook ME vs Sevier TN
    if me is not None and tn is not None:
        ok(me < tn, f"spot: Aroostook ME growing score {me:.0f} < Sevier TN {tn:.0f}")
    bal, aro = score("24510", "crime_score"), score("23003", "crime_score")  # Baltimore city vs Aroostook ME
    if bal is not None and aro is not None:
        ok(bal < 10 and aro > 70, f"spot: crime score Baltimore city {bal:.0f} (low) vs Aroostook ME {aro:.0f} (high)")


def check_water(conn) -> None:
    """Water theme: plausible counts, and well-known counties land on the right side."""
    n = conn.execute(text("""SELECT count(*) FILTER (WHERE on_ocean), count(*) FILTER (WHERE on_great_lake),
        count(*) FILTER (WHERE has_lake), count(*) FILTER (WHERE has_river) FROM county_metrics""")).one()
    ok(150 <= n[0] <= 300 and 60 <= n[1] <= 120 and 900 <= n[2] <= 1400 and 600 <= n[3] <= 1300,   # lakes
       f"water counts: ocean {n[0]}, Great Lakes {n[1]}, large lake {n[2]}, major river {n[3]}")
    spots = {"25001": "on_ocean", "41007": "on_ocean", "17031": "on_great_lake",
             "32003": "has_lake", "28149": "has_river", "29510": "has_river"}
    bad = [g for g, col in spots.items()
           if not conn.execute(text(f"SELECT {col} FROM county_metrics WHERE geoid = :g"), {"g": g}).scalar()]
    inland = conn.execute(text("SELECT on_ocean FROM county_metrics WHERE geoid = '47155'")).scalar()  # Sevier TN
    ok(not bad and inland is False, f"spot: coast/lake/river counties flagged, Sevier TN inland (misses: {bad})")


def check_comfort(conn) -> None:
    """Comfort, rent and jobs: well-known counties sit where everyone expects."""
    def val(col, geoid):
        return conn.execute(text(f"SELECT {col} FROM county_metrics WHERE geoid = :g"), {"g": geoid}).scalar()
    phoenix, sf = val("july_high_f", "04013"), val("july_high_f", "06075")          # Maricopa AZ, San Francisco CA
    ok(phoenix > 100 and sf < 72, f"spot: July high Phoenix {phoenix:.0f} F > 100, San Francisco {sf:.0f} F < 72")
    duluth, miami = val("jan_low_f", "27137"), val("jan_low_f", "12086")             # St. Louis MN, Miami-Dade FL
    ok(duluth < 5 and miami > 55, f"spot: January low Duluth {duluth:.0f} F < 5, Miami {miami:.0f} F > 55")
    muggy, dry = val("july_dewpoint_f", "12086"), val("july_dewpoint_f", "04013")
    ok(muggy > 70 and dry < 58, f"spot: July dew point Miami {muggy:.0f} F > 70, Phoenix {dry:.0f} F < 58")
    rent = val("median_rent", "06075")
    ok(rent and rent > 2000, f"spot: San Francisco median rent ${rent:,.0f} > $2,000")


# Federal land as % of each state's area, Congressional Research Service R42346
# ("Federal Land Ownership: Overview and Data", Feb 2020; 2018 data, five agencies).
CRS_FEDERAL_PCT = {"NV": 80.1, "UT": 63.1, "ID": 61.6, "OR": 52.9, "WY": 47.8, "CA": 45.4, "AZ": 38.6,
                   "CO": 35.9, "NM": 34.7, "MT": 29.0, "WA": 28.6, "IA": 0.3, "CT": 0.3, "KS": 0.5}


def check_public_land(conn) -> None:
    """PAD-US (from a mirror): state federal shares land within 5 points of CRS figures."""
    rows = dict(conn.execute(text("""SELECT c.state_abbr, sum(m.pct_federal_land * m.area_sqmi) / sum(m.area_sqmi)
        FROM county_metrics m JOIN counties c USING (geoid) GROUP BY 1""")).all())
    off = {st: round(rows.get(st) or -1, 1) for st, ref in CRS_FEDERAL_PCT.items() if abs((rows.get(st) or -99) - ref) > 5}
    ok(not off, f"federal land share by state within 5 points of CRS for {len(CRS_FEDERAL_PCT)} states (off: {off or 'none'})")
    smoky = conn.execute(text("SELECT pct_federal_land FROM county_metrics WHERE geoid = '47155'")).scalar()
    ok(25 < smoky < 40, f"spot: Sevier TN federal land {smoky:.1f}% (Great Smoky Mountains NP)")


def check_bls(conn) -> None:
    """BLS county unemployment: loaded for nearly every county, and close to ACS where both exist."""
    n, r, r_big = conn.execute(text("""SELECT count(unemployment_bls), corr(unemployment_bls, unemployment_pct),
        corr(unemployment_bls, unemployment_pct) FILTER (WHERE pop_2025 >= 250000) FROM county_metrics""")).one()
    if n == 0:
        print("[skip] BLS unemployment not loaded yet (add BLS_API_KEY to .env, then: make pipeline STATES=ALL ONLY=\"bls metrics export\")")
        return
    ok(n >= 3050, f"BLS unemployment for {n} counties")
    # ACS is a survey: in small counties it rests on a few households, so the two only agree
    # closely where ACS samples are large (r 0.41 under 10k people, 0.75 at 250k+).
    ok(r_big is not None and r_big > 0.6 and r > 0.35,
       f"BLS 2025 vs ACS 2020-2024 unemployment agree: r {r_big:.2f} in 250k+ counties (> 0.6), {r:.2f} overall (> 0.35)")


def check_soil_sampling(conn) -> None:
    """Soil sampled fill: sampling must land close to the full tabulation where both exist."""
    from pipeline.sources.ssurgo import VALIDATION
    if not VALIDATION.exists():
        print("[skip] soil sampling validation not run yet (make pipeline STATES=ALL ONLY=soil)")
        return
    v = json.loads(VALIDATION.read_text())
    ok(v["counties"] >= 20 and v["mae_lcc"] < 5 and v["mae_prime"] < 5,
       f"soil sampling vs tabulation on {v['counties']} counties: off by {v['mae_lcc']:.1f} pts (class I-III), "
       f"{v['mae_prime']:.1f} pts (prime); both under 5")


def check_broadband(conn) -> None:
    """FCC availability: full coverage, usually at least the subscription rate, known extremes.

    It correlates only weakly with subscriptions (r about 0.3), and that is expected: remote
    counties with no wired service still subscribe through satellite, which ACS counts.
    """
    n, above, arl, esm = conn.execute(text("""SELECT count(pct_bb_100_20),
        avg((pct_bb_100_20 >= pct_broadband - 5)::int),
        max(pct_bb_100_20) FILTER (WHERE geoid = '51013'), max(pct_bb_100_20) FILTER (WHERE geoid = '32009')
        FROM county_metrics""")).one()
    ok(n >= 3100 and above > 0.6 and arl >= 99 and esm < 20,
       f"broadband: FCC 100/20 for {n} counties, {above:.0%} at least the subscription rate (within 5 pts); "
       f"Arlington VA {arl:.0f}%, Esmeralda NV {esm:.1f}%")


def check_pm25(conn) -> None:
    """Satellite PM2.5 agrees with CHR's estimate in rank and level.

    Plain correlation is low (about 0.3) because CHR's 2025 release uses 2020 data, the year of
    the West Coast megafires (Mono CA 39, Clackamas OR 30 vs about 5 from the 3-year satellite
    mean), so ranks are compared instead.
    """
    n, rho, ratio = conn.execute(text("""SELECT count(pm25_sat), corr(p1, p2),
        percentile_cont(0.5) WITHIN GROUP (ORDER BY pm25_sat / nullif(pm25, 0))
        FROM (SELECT *, percent_rank() OVER (ORDER BY pm25) p1, percent_rank() OVER (ORDER BY pm25_sat) p2
              FROM county_metrics WHERE pm25 IS NOT NULL) x""")).one()
    n_all = conn.execute(text("SELECT count(pm25_sat) FROM county_metrics")).scalar()
    ok(n_all >= 3100 and rho > 0.5 and 0.7 < ratio < 1.4,
       f"PM2.5: satellite 2022-2024 for {n_all} counties, rank r={rho:.2f} with CHR, median ratio {ratio:.2f}")


def check_farmland_trend(conn) -> None:
    """Farmland brought forward: every county's growth since 2022 is a plausible state rate."""
    n, lo, hi = conn.execute(text("""SELECT count(farmland_value_now), min(farmland_value_now / farmland_value_acre),
        max(farmland_value_now / farmland_value_acre) FROM county_metrics WHERE farmland_value_acre > 0""")).one()
    ok(n >= 3000 and 0.9 <= lo and hi <= 1.6,
       f"farmland trend: {n} counties brought forward from 2022, growth x{lo:.2f} to x{hi:.2f}")


def check_people_weighting(conn) -> None:
    """Where-people-live means sit closer to the NOAA stations inside each county.

    Weather stations are mostly where people are, so a county's people-weighted January low and
    July high should match its own stations at least as well as the whole-area mean does,
    especially in mountain counties. Also two known counties move the expected way.
    """
    rows = conn.execute(text("""SELECT m.geoid, avg(s.jan_tmin_f), avg(s.jul_tmax_f),
            max(m.jan_low_f), max(m.jan_low_f_area), max(m.july_high_f), max(m.july_high_f_area),
            max(m.relief_m)
        FROM noaa_climate_stations s JOIN counties c ON ST_Intersects(c.geom, s.geom)
        JOIN county_metrics m USING (geoid) GROUP BY m.geoid""")).all()
    def mae(i_sta, i_val, only=None):
        e = [abs(r[i_val] - r[i_sta]) for r in rows if r[i_sta] is not None and r[i_val] is not None and (only is None or only(r))]
        return float(np.median(e)), len(e)
    hilly = lambda r: r[7] is not None and r[7] > 500
    jp, n = mae(1, 3); ja, _ = mae(1, 4); hp, nh = mae(1, 3, hilly); ha, _ = mae(1, 4, hilly)
    tp, _ = mae(2, 5); ta, _ = mae(2, 6)
    # January lows tie overall (cold air pools in valleys where towns sit); the gain is in July and mountain counties.
    ok(jp <= ja + 0.05 and hp < ha and tp <= ta,
       f"where people live: county vs its NOAA stations, January low median error {jp:.2f} F (whole area {ja:.2f}), "
       f"mountain counties {hp:.2f} vs {ha:.2f} (n={nh}), July high {tp:.2f} vs {ta:.2f} ({n} counties)")
    sev, sev_a, kern, kern_a = conn.execute(text("""SELECT
        max(frost_free_days) FILTER (WHERE geoid = '47155'), max(frost_free_days_area) FILTER (WHERE geoid = '47155'),
        max(pm25_sat) FILTER (WHERE geoid = '06029'), max(pm25_sat_area) FILTER (WHERE geoid = '06029')
        FROM county_metrics""")).one()
    ok(sev > sev_a and kern > kern_a,
       f"where people live: Sevier TN frost-free {sev:.0f} days (whole county {sev_a:.0f}); Kern CA PM2.5 {kern:.1f} (whole county {kern_a:.1f})")


def check_drinking_water(conn) -> None:
    """EPA water agrees in direction with the CHR yes/no flag built from the same SDWIS data."""
    flagged, clean = conn.execute(text("""SELECT
        avg(pct_pop_water_violation) FILTER (WHERE water_violation > 0),
        avg(pct_pop_water_violation) FILTER (WHERE water_violation = 0) FROM county_metrics""")).one()
    ok(flagged is not None and flagged > 2 * clean,
       f"drinking water: CHR-flagged counties average {flagged:.1f}% of people on a violating system vs {clean:.1f}% unflagged")


def check_export(conn) -> None:
    """The web files exist and match the database."""
    for path in (SHAPES_PATH, OUT_PATH, METRICS_PATH):
        if not path.exists():
            ok(False, f"{path} exists")
            return
    feats = json.loads(SHAPES_PATH.read_text())["features"]
    states = {f["properties"]["state_abbr"] for f in feats}
    db_n = conn.execute(text("SELECT count(*) FROM counties WHERE state_abbr = ANY(:s)"),
                        {"s": sorted(states)}).scalar()
    ok(len(feats) == db_n and len(feats) > 0,
       f"{SHAPES_PATH}: {len(feats)} features ({db_n} in database for exported states)")
    ok(OUT_PATH.read_bytes()[:7] == b"PMTiles" and OUT_PATH.stat().st_mtime >= SHAPES_PATH.stat().st_mtime,
       f"{OUT_PATH} is a PMTiles file built from the current shapes ({OUT_PATH.stat().st_size / 1e6:.1f} MB)")
    metrics = json.loads(METRICS_PATH.read_text())["counties"]
    shape_ids = {f["properties"]["geoid"] for f in feats}
    ok(set(metrics) == shape_ids, f"{METRICS_PATH}: same {len(metrics)} counties as the shapes")
    pcts = [v for c in metrics.values() for v in c["pct"].values()]
    ok(pcts and min(pcts) >= 0 and max(pcts) <= 100, f"percentiles within 0-100 ({len(pcts)} values)")
    ok(all(set(c["ref"]) == set(EXPORT_SCORES) and c.get("name") and len(c.get("bbox", [])) == 4
           for c in metrics.values()), "every county has a name, bbox, and all 12 reference scores")


def check_states(conn) -> None:
    """State overview data: all 49, totals add up, known facts hold."""
    path = Path("web/data/states.json")
    if not path.exists():
        ok(False, f"{path} exists")
        return
    st = json.loads(path.read_text())["states"]
    ok(len(st) == 49, f"{path}: {len(st)} states (48 + DC)")
    county_pop = conn.execute(text("SELECT sum(pop_2025) FROM county_metrics")).scalar()
    ok(abs(sum(s["pop"] for s in st.values()) - county_pop) < 1,
       f"state populations sum to the county total ({sum(s['pop'] for s in st.values()):,})")
    ok(sum(s["n_counties"] for s in st.values()) == 3109, "every county counted in exactly one state")
    vote_ok = all(abs(s["rep_pct"] + s["dem_pct"] + s["other_pct"] - 100) < 0.1 for s in st.values())
    ok(vote_ok, "2024 vote shares add to 100% in every state")
    shares = ["pct_pop_rural", "pct_land_rural", "pct_bachelors", "pct_broadband"]
    ok(all(0 <= s[k] <= 100 for s in st.values() for k in shares), f"shares within 0-100 ({', '.join(shares)})")
    core = ["home_value", "median_income", "frost_free_days", "top_income_pct", "combined_sales_pct", "governor"]
    ok(all(s[k] is not None for s in st.values() for k in core), "no missing core state facts")
    ok(all(len(s["cities"]) == (1 if a == "DC" else 5) for a, s in st.items()), "5 biggest cities per state (DC: 1)")
    spots = [
        (st["TN"]["cities"][0]["name"] == "Nashville", "TN biggest city is Nashville"),
        (st["TX"]["cities"][0]["name"] == "Houston", "TX biggest city is Houston"),
        (st["NJ"]["cities"][1]["name"] == "Jersey City", "NJ 2nd city is Jersey City (name cleaning)"),
        (st["TX"]["top_income_pct"] == 0 and st["CA"]["top_income_pct"] == 13.3, "TX no income tax, CA 13.3%"),
        (st["OR"]["combined_sales_pct"] == 0, "OR has no sales tax"),
        (60 < st["WY"]["rep_pct"] < 80 and 85 < st["DC"]["dem_pct"] < 95, "WY votes R, DC votes D (2024)"),
        (st["VT"]["pct_pop_rural"] > 50 and st["NJ"]["pct_pop_rural"] == 0, "VT mostly rural, NJ all metro"),
        # the Jan 2027 entries reproduce NCSL's list of new Democratic trifectas and broken Republican ones
        ({a for a, s in st.items() if a != "DC" and s["gov_next"] == s["house_next"] == s["senate_next"] == "D"
          and not s["governor"] == s["house"] == s["senate"] == "D"} == {"AZ", "MI", "MN", "NV", "PA", "WI"}
         and all(not (st[a]["gov_next"] == st[a]["house_next"] == st[a]["senate_next"] == "R") for a in ("GA", "IA", "NH", "OH", "TX")),
         "Jan 2027 control matches NCSL's new D trifectas (AZ MI MN NV PA WI) and broken R ones (GA IA NH OH TX)"),
    ]
    for cond, msg in spots:
        ok(cond, f"state spot check: {msg}")
    tiles_path = Path("web/data/states.pmtiles")
    ok(tiles_path.exists() and tiles_path.read_bytes()[:7] == b"PMTiles", f"{tiles_path} is a PMTiles file")


def check_web_basemap() -> None:
    """Satellite imagery stays off the national view: it must start at zoom 8 or closer."""
    import re
    app = Path("web/app.js").read_text()
    html = Path("web/index.html").read_text()
    zooms = [int(z) for z in re.findall(r"const SAT_(?:AUTO|ON)_ZOOM = (\d+)", app)]
    ok("basemap.nationalmap.gov" in app and len(zooms) == 2 and min(zooms) >= 8 and 'id="basemap"' in html,
       f"satellite layer uses USGS imagery, starts at zoom {min(zooms) if zooms else '?'}+, has a basemap switch")


def check_bios() -> None:
    """County overviews: every county has the full facts row (population, seat,
    founding year, towns) and at least one section; sections hold at most 3 sentences; two known
    counties say what they are known for. Coverage is reported (all 3,109 once the full fetch has run)."""
    if not wiki.OUT.exists():
        ok(True, "bios: web/data/bios.json not built yet (stage 'bios')")
        return
    bios = json.loads(wiki.OUT.read_text())
    need = ("pop", "seat", "founded", "towns")
    missing = {k: [g for g, b in bios.items() if b["facts"].get(k) in (None, [])] for k in need}
    no_named = sum(not b["facts"].get("named") for b in bios.values())
    per_sec = max(len(wiki.split_sentences(" ".join(v))) for b in bios.values() for v in b["sections"].values())
    empty = [g for g, b in bios.items() if not b["sections"]]
    text_of = lambda g: " ".join(s for v in bios[g]["sections"].values() for s in v) if g in bios else ""
    spot_ok = all(g not in bios or w in text_of(g) for g, w in {"47127": "Jack Daniel", "47155": "Great Smoky"}.items())
    # "Known for" must be what the place is known for: expected landmarks, and
    # never a forecast, study, ranking or election sentence.
    known_of = lambda g: " ".join(bios[g]["sections"].get("known", [])) if g in bios else None
    expect = {"47149": "Stones River", "47037": "Music City", "47031": "Bonnaroo", "47127": "Jack Daniel"}
    known_bad = [g for g in expect if known_of(g) is not None and expect[g] not in known_of(g)]
    leaks = [g for g, b in bios.items() for x in b["sections"].get("known", []) if wiki.NOT_KNOWN.search(x)]
    ok(not known_bad and not leaks,
       f"bios Known for: Rutherford names Stones River, Davidson Music City, Coffee Bonnaroo, Moore Jack Daniel; "
       f"{sum('known' in b['sections'] for b in bios.values())} of {len(bios)} counties have one; no forecast/ranking sentences"
       + (f"; MISSING in {known_bad}" if known_bad else "") + (f"; LEAKS in {leaks[:5]}" if leaks else ""))
    # Full-country coverage: thin Wikipedia articles leave a few gaps, so allow small shares.
    cov = len(bios) >= 3100 and len(missing["seat"]) <= 20 and len(missing["founded"]) <= 20 \
        and len(missing["pop"]) == 0 and len(missing["towns"]) <= 80 and len(empty) <= 40
    # Street View link: the biggest town needs a Gazetteer point inside the lower 48.
    no_pt = [g for g, b in bios.items() if b["facts"]["towns"] and not (
        24 < (b["facts"]["towns"][0][2] or 0) < 50 and -125 < (b["facts"]["towns"][0][3] or 0) < -66)]
    ok(len(no_pt) <= 5, f"bios: biggest town has coordinates for all but {len(no_pt)} counties")
    ok(cov and per_sec <= 3 and spot_ok,
       f"bios: {len(bios)} counties; facts missing {{{', '.join(f'{k}: {len(v)}' for k, v in missing.items())}}}, "
       f"no namesake {no_named}; at most {per_sec} sentences per section; {len(empty)} with no section; "
       f"Moore TN names Jack Daniel, Sevier TN the Smokies")


def main() -> int:
    """Run every check; exit non-zero if any failed."""
    try:
        with get_engine().connect() as conn:
            check_database(conn)
            check_counties(conn)
            check_metrics(conn)
            check_metric_ranges(conn)
            check_scores(conn)
            check_ct_crosswalk(conn)
            check_drive(conn)
            check_frost_vs_noaa(conn)
            check_prism_vs_noaa(conn)
            check_solar_vs_power(conn)
            check_spec_spots(conn)
            check_water(conn)
            check_comfort(conn)
            check_public_land(conn)
            check_bls(conn)
            check_soil_sampling(conn)
            check_drinking_water(conn)
            check_broadband(conn)
            check_pm25(conn)
            check_farmland_trend(conn)
            check_people_weighting(conn)
            check_export(conn)
            check_states(conn)
        check_web_basemap()
        check_bios()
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
