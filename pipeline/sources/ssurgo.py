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


def load(engine: Engine, states: list[str]) -> None:
    """Stage % class I-III and % prime per county, then crosswalk into raw_values."""
    with engine.begin() as conn:
        # Land area for the coverage test. Old CT codes aren't in counties, so
        # they skip the test (the crosswalk spreads them anyway).
        land = dict(conn.execute(text("SELECT geoid, aland_m2 * :k FROM counties"),
                                 {"k": ACRES_PER_M2}).all())
    staged, low_coverage = [], []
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
            staged += [{"g": geoid, "m": "pct_lcc_1_3", "v": pct_lcc},
                       {"g": geoid, "m": "pct_prime", "v": pct_prime}]
    with engine.begin() as conn:
        # Replace only the states being loaded; other states' soil rows stay.
        conn.execute(text("DELETE FROM source_values WHERE metric IN ('pct_lcc_1_3', 'pct_prime') "
                          "AND left(geoid, 2) = ANY(:f)"), {"f": [CONUS_STATES[s] for s in states]})
        conn.execute(text("INSERT INTO source_values (geoid, metric, value) VALUES (:g, :m, :v) "
                          "ON CONFLICT (geoid, metric) DO UPDATE SET value = EXCLUDED.value"), staged)
    log.info("Soil: %d county rows; low survey coverage (no data): %s",
             len(staged) // 2, low_coverage or "none")
    nass.crosswalk(engine)
