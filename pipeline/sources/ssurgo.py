"""Soil quality (criterion 4) from USDA NRCS SSURGO via Soil Data Access.

Soil Data Access is a public SQL web service over the national soil survey.
SSURGO already records how many acres of each soil map unit fall inside each
county (tables laoverlap + muaoverlap), so one query per state gives:

- pct_lcc_1_3: % of surveyed land in non-irrigated land capability class I-III
  (suitable for cultivation with no more than moderate limitations)
- pct_prime:   % rated prime farmland, including conditional ratings such as
  "prime if drained" or "if protected from flooding" (common, long-met
  conditions in the Midwest and East), but NOT any rating that depends on
  irrigation, so deserts don't get credit for imported water

Percentages are taken over the map-unit acres SSURGO has tabulated for the
county. For about 2% of counties that table is incomplete even though the
county is fully surveyed (Autauga County, AL: 148k of 386k acres tabulated),
so we accept any county whose tabulated acres reach 10% of its land; below
that the sample is too small and the county gets "no data". Responses
are cached as JSON.

Sampled fill: where the tabulation covers under half of a county's land
(about 105 counties: Spokane, Ada and Marin have empty acre totals, Virginia's
independent cities aren't tabulated at all, Wyoming's big counties only in part),
we read the soil map itself instead. 400 seeded random points are dropped in the
county (PostGIS ST_GeneratePoints) and Soil Data Access returns the SSURGO map unit
under each one; the shares of points in class I-III and prime farmland estimate the
county shares (about +/-2.5 points). To measure that error, the same sampling runs on
25 fully tabulated counties and the comparison is saved for make check.
SSURGO still uses Connecticut's old counties, so values go through
source_values and sql/ct_crosswalk.sql. Public domain.
"""

import json
import logging

import requests
from sqlalchemy import Engine, text

from pipeline.download import RAW_DIR
from pipeline.sources import nass
from pipeline.states import CONUS_STATES

log = logging.getLogger(__name__)

SDA_URL = "https://sdmdataaccess.sc.egov.usda.gov/Tabular/post.rest"
CACHE = RAW_DIR / "ssurgo"
MIN_COVERAGE = 0.10
SAMPLE_BELOW = 0.50      # sample the soil map where tabulated acres cover under half the land
SAMPLE_N = 400
VALIDATE_N = 25
SAMPLE_DIR = CACHE / "samples"
VALIDATION = RAW_DIR.parent / "processed" / "soil_sampling_validation.json"
PRIME = ("All areas are prime farmland",)
ACRES_PER_M2 = 1 / 4046.8564224

QUERY = """
SELECT lo.areasymbol AS county,
       SUM(mao.areaovacres) AS total_ac,
       SUM(CASE WHEN ma.niccdcd IN ('1', '2', '3') THEN mao.areaovacres ELSE 0 END) AS lcc13_ac,
       SUM(CASE WHEN mu.farmlndcl = 'All areas are prime farmland'
                  OR (mu.farmlndcl LIKE 'Prime farmland if%' AND mu.farmlndcl NOT LIKE '%irrigated%')
                THEN mao.areaovacres ELSE 0 END) AS prime_ac
FROM laoverlap lo
JOIN muaoverlap mao ON mao.lareaovkey = lo.lareaovkey
JOIN mapunit mu ON mu.mukey = mao.mukey
LEFT JOIN muaggatt ma ON ma.mukey = mu.mukey
WHERE lo.areatypename = 'County or Parish' AND lo.areasymbol LIKE '{state}%'
GROUP BY lo.areasymbol
"""


def fetch_state(state: str) -> list[dict]:
    """County acre totals for one state, from cache or Soil Data Access."""
    path = CACHE / f"{state}.json"
    if path.exists():
        return json.loads(path.read_text())
    log.info("Querying Soil Data Access for %s", state)
    resp = requests.post(SDA_URL, json={"format": "JSON+COLUMNNAME", "query": QUERY.format(state=state)},
                         timeout=300)
    resp.raise_for_status()
    table = resp.json().get("Table", [])
    rows = [dict(zip(table[0], r)) for r in table[1:]] if table else []
    CACHE.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(rows))
    return rows


def _is_prime(farmlndcl: str | None) -> bool:
    """Same rule as QUERY: prime, or conditionally prime, but never only-if-irrigated."""
    f = farmlndcl or ""
    return f in PRIME or (f.startswith("Prime farmland if") and "irrigated" not in f)


def sample_county(engine: Engine, geoid: str) -> dict | None:
    """% class I-III and % prime from SAMPLE_N random points on the soil map (cached per county)."""
    path = SAMPLE_DIR / f"{geoid}.json"
    if not path.exists():
        with engine.connect() as conn:
            pts = conn.execute(text("""SELECT ST_X(g), ST_Y(g) FROM (
                SELECT (ST_Dump(ST_GeneratePoints(geom, :n, :seed))).geom AS g FROM counties WHERE geoid = :g) s"""),
                {"n": SAMPLE_N, "seed": int(geoid), "g": geoid}).all()
        lookups = " UNION ALL ".join(
            f"SELECT {i} AS pid, mukey FROM SDA_Get_Mukey_from_intersection_with_WktWgs84('point({x:.5f} {y:.5f})')"
            for i, (x, y) in enumerate(pts))
        query = f"""SELECT p.pid, p.mukey, ma.niccdcd, mu.farmlndcl FROM ({lookups}) p
                    LEFT JOIN mapunit mu ON mu.mukey = p.mukey LEFT JOIN muaggatt ma ON ma.mukey = p.mukey"""
        resp = requests.post(SDA_URL, json={"format": "JSON+COLUMNNAME", "query": query}, timeout=300)
        resp.raise_for_status()
        table = resp.json().get("Table", [])
        rows = [dict(zip(table[0], r)) for r in table[1:]] if table else []
        SAMPLE_DIR.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(rows))
    rows = {}
    for r in json.loads(path.read_text()):
        rows.setdefault(r["pid"], r)     # a point on a polygon edge can return two map units: keep one
    if len(rows) < SAMPLE_N / 4:
        return None                      # mostly outside surveyed land: too few points to say
    n = len(rows)
    return {"pct_lcc_1_3": 100 * sum(r["niccdcd"] in ("1", "2", "3") for r in rows.values()) / n,
            "pct_prime": 100 * sum(_is_prime(r["farmlndcl"]) for r in rows.values()) / n, "points": n}


def validate_sampling(engine: Engine, tabulated: dict[str, dict]) -> None:
    """Sample VALIDATE_N fully tabulated counties and save how far sampling lands from the tabulation."""
    full = sorted(g for g, t in tabulated.items() if t["coverage"] >= 0.9 and not g.startswith("09"))
    picks = full[:: max(1, len(full) // VALIDATE_N)][:VALIDATE_N]
    diffs = []
    for g in picks:
        s = sample_county(engine, g)
        if s:
            diffs.append({"geoid": g, "lcc_tab": tabulated[g]["pct_lcc_1_3"], "lcc_sample": s["pct_lcc_1_3"],
                          "prime_tab": tabulated[g]["pct_prime"], "prime_sample": s["pct_prime"]})
    mae = lambda a, b: sum(abs(d[a] - d[b]) for d in diffs) / len(diffs)
    out = {"counties": len(diffs), "mae_lcc": mae("lcc_tab", "lcc_sample"), "mae_prime": mae("prime_tab", "prime_sample"),
           "detail": diffs}
    VALIDATION.parent.mkdir(parents=True, exist_ok=True)
    VALIDATION.write_text(json.dumps(out, indent=1))
    log.info("Soil sampling vs tabulation on %d counties: mean abs difference %.1f pts (class I-III), %.1f pts (prime)",
             out["counties"], out["mae_lcc"], out["mae_prime"])


def load(engine: Engine, states: list[str]) -> None:
    """Stage % class I-III and % prime per county, then crosswalk into raw_values."""
    with engine.begin() as conn:
        # Land area for the coverage test. Old CT codes aren't in counties, so
        # they skip the test (the crosswalk spreads them anyway).
        land = dict(conn.execute(text("SELECT geoid, aland_m2 * :k FROM counties"),
                                 {"k": ACRES_PER_M2}).all())
    staged, low_coverage, tabulated = [], [], {}
    for state in states:
        for r in fetch_state(state):
            geoid = CONUS_STATES[state] + r["county"][2:]
            total = float(r["total_ac"] or 0)
            if geoid in land and total < MIN_COVERAGE * land[geoid]:
                low_coverage.append(geoid)
                pct_lcc = pct_prime = None
            else:
                pct_lcc = float(r["lcc13_ac"]) / total * 100 if total else None
                pct_prime = float(r["prime_ac"]) / total * 100 if total else None
            if geoid in land:
                tabulated[geoid] = {"coverage": total / land[geoid], "pct_lcc_1_3": pct_lcc, "pct_prime": pct_prime}
            staged += [{"g": geoid, "m": "pct_lcc_1_3", "v": pct_lcc},
                       {"g": geoid, "m": "pct_prime", "v": pct_prime}]
    # Sampled fill: counties the tabulation misses or covers under half of. Connecticut is
    # left to the crosswalk (its soil survey still uses the old counties).
    fips = {CONUS_STATES[s] for s in states}
    thin = sorted(g for g in land if g[:2] in fips and not g.startswith("09")
                  and tabulated.get(g, {"coverage": 0})["coverage"] < SAMPLE_BELOW)
    log.info("Soil: sampling the soil map for %d counties under %d%% tabulated (cached after the first run)",
             len(thin), SAMPLE_BELOW * 100)
    filled = 0
    for i, g in enumerate(thin):
        s = sample_county(engine, g)
        if i and i % 10 == 0:
            log.info("  sampled %d of %d", i, len(thin))
        if not s:
            continue
        staged = [r for r in staged if r["g"] != g]
        staged += [{"g": g, "m": "pct_lcc_1_3", "v": s["pct_lcc_1_3"]}, {"g": g, "m": "pct_prime", "v": s["pct_prime"]}]
        filled += 1
    log.info("Soil: %d of %d thin counties filled by sampling", filled, len(thin))
    if len(states) == len(CONUS_STATES):
        validate_sampling(engine, tabulated)
    with engine.begin() as conn:
        # Replace only the states being loaded; other states' soil rows stay.
        conn.execute(text("DELETE FROM source_values WHERE metric IN ('pct_lcc_1_3', 'pct_prime') "
                          "AND left(geoid, 2) = ANY(:f)"), {"f": [CONUS_STATES[s] for s in states]})
        conn.execute(text("INSERT INTO source_values (geoid, metric, value) VALUES (:g, :m, :v) "
                          "ON CONFLICT (geoid, metric) DO UPDATE SET value = EXCLUDED.value"), staged)
    missing = sorted(g for g in land if g[:2] in fips and not g.startswith("09")
                     and not any(r["g"] == g and r["v"] is not None for r in staged))
    log.info("Soil: %d county rows; tabulated under 10%%: %d (then sampled); still no data: %s",
             len(staged) // 2, len(low_coverage), missing or "none")
    nass.crosswalk(engine)
