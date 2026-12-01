"""Write the static site's data files to web/data/.

Two files, joined in the browser by geoid:
- counties.pmtiles: vector tiles of the shapes (what the map draws), built by
  tippecanoe from data/processed/counties_shapes.geojson (pipeline/tiles.py).
- metrics.json: per county, the raw values, their percentile ranks (0-100,
  low to high), and the reference sub-scores of the default profile. The
  browser turns raw values + percentiles into sub-scores using the user's own
  scoring settings (web/scoring.js).
metrics.json also carries each county's name and bounding box, so the page can
list and zoom to counties without reading the tiles.
"""

import datetime as dt
import json
import logging
import math
from pathlib import Path

import geopandas as gpd
import pandas as pd
from sqlalchemy import Engine

from pipeline import tiles
from pipeline.states import CONUS_STATES

log = logging.getLogger(__name__)

SHAPES_PATH = Path("data/processed/counties_shapes.geojson")
OUT_PATH = Path("web/data/counties.pmtiles")
METRICS_PATH = Path("web/data/metrics.json")
STATE_SHAPES_PATH = Path("data/processed/states_shapes.geojson")
STATE_TILES_PATH = Path("web/data/states.pmtiles")
STATES_PATH = Path("web/data/states.json")

SHAPES_QUERY = """
SELECT geoid, full_name, state_abbr, geom
FROM counties WHERE statefp = ANY(%(fips)s) ORDER BY geoid
"""

INFO_QUERY = """
SELECT geoid, full_name || ', ' || state_abbr AS name,
       ST_XMin(geom) AS x0, ST_YMin(geom) AS y0, ST_XMax(geom) AS x1, ST_YMax(geom) AS y1
FROM counties WHERE statefp = ANY(%(f)s)
"""

# Raw metrics shipped to the browser, with decimal places kept.
RAW = {
    # Band metrics (precip, relief, miles) keep extra digits so the browser's
    # curve scores match the SQL reference to within a few hundredths.
    "ghi_annual": 2, "ghi_winter": 2, "frost_free_days": 0, "precip_in": 2,
    "july_high_f": 1, "jan_low_f": 1, "july_dewpoint_f": 1, "unemployment_pct": 1, "median_rent": 0,
    "pct_public_land": 1, "pct_public_open": 1, "pct_federal_land": 1,
    "fmr_2br": 0, "unemployment_bls": 1,
    "home_value_now": 0,
    "pct_pop_water_violation": 1,
    "drive_min_hospital": 0,
    "pct_bb_100_20": 1, "pct_fiber": 0,
    "pm25_sat": 1,
    "farmland_value_now": 0,
    "frost_free_days_area": 0, "precip_in_area": 1, "july_high_f_area": 0, "jan_low_f_area": 0, "july_dewpoint_f_area": 0, "ghi_annual_area": 2, "pm25_sat_area": 1,   # whole-county means
    "pct_lcc_1_3": 1, "pct_prime": 1, "pct_gentle_slope": 1, "relief_m": 1,
    "density_per_sqmi": 1, "rucc_2023": 0, "miles_to_town": 2, "pop_change_pct": 2,
    "home_value": 0, "farmland_value_acre": 0, "loss_rate_pct": 4, "small_farms_per_1k": 2,
    "land_area_sqmi": 0,
    # M4c
    "property_tax_pct": 3, "median_age": 1, "median_income": 0, "pct_bachelors": 2, "pct_with_children": 2,
    "pct_white": 1, "pct_black": 1, "pct_hispanic": 1, "pct_asian": 1, "pct_native": 1,
    "primary_care_per_100k": 1, "pct_broadband": 1, "pm25": 1, "drought_pct": 2,
    "violent_per_100k": 0, "property_per_100k": 0, "crime_coverage_pct": 0,
    "drive_min_10k": 2, "drive_min_50k": 2, "drive_min_100k": 2, "drive_min_250k": 2,
    "drive_min_400k": 2, "drive_min_1m": 2, "drive_min_2m": 2, "drive_min_5m": 2,
    "pct_water": 2,
}
SCORES = ["solar_score", "growing_score", "rain_score", "soil_score", "terrain_score", "rural_score",
          "remote_score", "migration_score", "cost_score", "hazard_score", "community_score", "tax_score",
          "near_city_score", "internet_score", "healthcare_score", "property_tax_score", "air_score",
          "water_score", "drought_score", "age_score", "income_score", "education_score", "children_score",
          "crime_score"]


# Where each county's current home value comes from.
HOME_VALUE_SRC = {1: "Zillow ZHVI", 2: "ACS x FHFA county price growth", 3: "ACS x FHFA state price growth",
                  4: "ACS x Zillow price growth (old Connecticut county)"}


def city_label(name):
    """Census urban-area name -> the name people use: "Los Angeles--Long Beach--Anaheim, CA"
    -> "Los Angeles, CA"; "Nashville-Davidson, TN" -> "Nashville, TN"; "Boise City, ID" -> "Boise, ID"."""
    name = _clean(name)
    if not name or ", " not in name:
        return name
    from pipeline.sources.statedata import clean_place
    places, states = name.rsplit(", ", 1)
    return f"{clean_place(places.split('--')[0])}, {states.split('--')[0]}"


def _clean(v, digits=None):
    """JSON-safe value: NaN/None -> None, floats rounded."""
    if v is None or (isinstance(v, float) and math.isnan(v)):
        return None
    if digits is not None:
        return round(float(v), digits) if digits else int(round(float(v)))
    return v


def export(engine: Engine, states: list[str]) -> Path:
    """Write counties.geojson (shapes) and metrics.json (numbers) for the states."""
    fips = [CONUS_STATES[s] for s in states]
    write_shapes(engine, fips)
    write_metrics(engine, fips, states)
    write_states(engine)
    return OUT_PATH


def write_shapes(engine: Engine, fips: list[str]) -> None:
    """Shapes to GeoJSON (coordinates rounded to about 1 m), then to PMTiles."""
    gdf = gpd.read_postgis(SHAPES_QUERY, engine, geom_col="geom", params={"fips": fips})
    data = json.loads(gdf.to_json(drop_id=True, to_wgs84=True))
    data["features"] = [_round_feature(f) for f in data["features"]]
    SHAPES_PATH.parent.mkdir(parents=True, exist_ok=True)
    SHAPES_PATH.write_text(json.dumps(data, separators=(",", ":")))
    log.info("Wrote %s: %d counties, %.1f MB", SHAPES_PATH, len(gdf), SHAPES_PATH.stat().st_size / 1e6)
    OUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    tiles.build(SHAPES_PATH, OUT_PATH)


def write_metrics(engine: Engine, fips: list[str], states: list[str]) -> None:
    """Raw values, percentiles, and reference scores keyed by geoid."""
    with engine.connect() as conn:
        m = pd.read_sql(
            "SELECT c.geoid, m.*, s.* FROM counties c JOIN county_metrics m USING (geoid) "
            "LEFT JOIN county_scores s USING (geoid) WHERE c.statefp = ANY(%(f)s)",
            conn, params={"f": fips})
        m = m.loc[:, ~m.columns.duplicated()].set_index("geoid")
        pct = pd.read_sql("SELECT p.geoid, p.metric, p.pct FROM county_pct p JOIN counties c USING (geoid) "
                          "WHERE c.statefp = ANY(%(f)s)", conn, params={"f": fips})
        info = pd.read_sql(INFO_QUERY, conn, params={"f": fips}).set_index("geoid")
    pct_by = pct.pivot(index="geoid", columns="metric", values="pct")
    counties = {}
    for geoid, row in m.iterrows():
        raw = {k: _clean(row[k], d) for k, d in RAW.items()}
        raw["nearest_town"] = _clean(row["nearest_town"])
        raw["has_income_tax"] = None if pd.isna(row["has_income_tax"]) else bool(row["has_income_tax"])
        raw["water_violation"] = None if pd.isna(row["water_violation"]) else bool(row["water_violation"] > 0)
        for k in ("on_ocean", "on_great_lake", "has_lake", "has_river"):   # water yes/no
            raw[k] = None if pd.isna(row[k]) else bool(row[k])
        for k in ("city_10k", "city_50k", "city_100k", "city_250k", "city_400k", "city_1m", "city_2m", "city_5m"):
            raw[k] = city_label(row[k])
        for k in ("ocean_name", "great_lake_name", "lake_name", "river_name"):
            raw[k] = _clean(row[k])
        raw["home_value_src"] = HOME_VALUE_SRC.get(_clean(row["home_value_src"], 0))
        p = pct_by.loc[geoid].dropna().round(2).to_dict() if geoid in pct_by.index else {}
        i = info.loc[geoid]
        counties[geoid] = {
            "name": i["name"],
            "bbox": [round(i["x0"], 3), round(i["y0"], 3), round(i["x1"], 3), round(i["y1"], 3)],
            "raw": raw,
            "pct": p,
            "ref": {k: _clean(row[k], 2) for k in SCORES},
        }
    out = {"generated": dt.date.today().isoformat(), "states": states, "counties": counties}
    METRICS_PATH.write_text(json.dumps(out, separators=(",", ":")))
    log.info("Wrote %s: %d counties, %.2f MB", METRICS_PATH, len(counties), METRICS_PATH.stat().st_size / 1e6)


def write_states(engine: Engine) -> None:
    """State outlines (states.pmtiles) and the state card numbers (states.json).

    Always all 49 (lower 48 + DC). The county roll-ups (sql/state_metrics.sql) cover
    whichever counties are loaded, so they are only complete after a STATES=ALL run.
    """
    with engine.connect() as conn:
        sm = pd.read_sql("SELECT * FROM state_metrics", conn).set_index("state_abbr")
        cities = pd.read_sql("SELECT * FROM state_cities ORDER BY state_abbr, rank", conn)
        bbox = pd.read_sql("SELECT state_abbr, ST_XMin(geom) x0, ST_YMin(geom) y0, ST_XMax(geom) x1, "
                           "ST_YMax(geom) y1 FROM states", conn).set_index("state_abbr")
    shapes = gpd.read_postgis("SELECT state_abbr, name, geom FROM states", engine, geom_col="geom")
    data = json.loads(shapes.to_json(drop_id=True, to_wgs84=True))
    data["features"] = [_round_feature(f) for f in data["features"]]
    STATE_SHAPES_PATH.write_text(json.dumps(data, separators=(",", ":")))
    tiles.build(STATE_SHAPES_PATH, STATE_TILES_PATH, layer="states", props=("state_abbr", "name"))

    out = {}
    for st, row in sm.iterrows():
        rec = {k: (_clean(v, 2) if isinstance(v, float) else _clean(v)) for k, v in row.items()}
        rec["pop"] = int(row["pop"])
        b = bbox.loc[st]
        rec["bbox"] = [round(b["x0"], 3), round(b["y0"], 3), round(b["x1"], 3), round(b["y1"], 3)]
        rec["cities"] = [{"name": r.name, "pop": int(r.pop)} for r in cities[cities.state_abbr == st].itertuples()]
        out[st] = rec
    STATES_PATH.write_text(json.dumps({"generated": dt.date.today().isoformat(), "states": out},
                                      separators=(",", ":")))
    log.info("Wrote %s: %d states; %s", STATES_PATH, len(out), STATE_TILES_PATH)


def _round_feature(feature: dict) -> dict:
    """Round every coordinate in a (Multi)Polygon feature to 5 decimals."""
    def rnd(x):
        return [rnd(v) for v in x] if isinstance(x[0], list) else [round(x[0], 5), round(x[1], 5)]
    feature["geometry"]["coordinates"] = rnd(feature["geometry"]["coordinates"])
    return feature
