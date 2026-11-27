"""Write county shapes + metrics to web/data/ for the static site."""

import json
import logging
from pathlib import Path

import geopandas as gpd
from sqlalchemy import Engine

from pipeline.states import CONUS_STATES

log = logging.getLogger(__name__)

OUT_PATH = Path("web/data/counties.geojson")

QUERY = """
SELECT c.geoid, c.name, c.full_name, c.state_abbr,
       round(m.land_area_sqmi::numeric, 1)::float AS land_area_sqmi,
       round(m.area_sqmi::numeric, 1)::float AS area_sqmi,
       -- Raw values (rounded for display and file size)
       round(m.ghi_annual::numeric, 2)::float AS ghi_annual,
       round(m.ghi_winter::numeric, 2)::float AS ghi_winter,
       round(m.frost_free_days::numeric, 0)::float AS frost_free_days,
       round(m.precip_in::numeric, 1)::float AS precip_in,
       -- 0-100 sub-scores; the browser combines them with the user's weights
       round(s.solar_score::numeric, 1)::float AS solar_score,
       round(s.growing_score::numeric, 1)::float AS growing_score,
       round(s.rain_score::numeric, 1)::float AS rain_score,
       c.geom
FROM counties c
JOIN county_metrics m USING (geoid)
LEFT JOIN county_scores s USING (geoid)
WHERE c.statefp = ANY(%(fips)s)
ORDER BY c.geoid
"""


def export(engine: Engine, states: list[str]) -> Path:
    """Export the requested states as one GeoJSON file.

    Coordinates are rounded to 5 decimals (about 1 m), which is far finer than
    a 1:500k source and roughly halves the file size.
    """
    fips = [CONUS_STATES[s] for s in states]
    gdf = gpd.read_postgis(QUERY, engine, geom_col="geom", params={"fips": fips})
    data = json.loads(gdf.to_json(drop_id=True, to_wgs84=True))
    data["features"] = [_round_feature(f) for f in data["features"]]
    OUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    OUT_PATH.write_text(json.dumps(data, separators=(",", ":")))
    log.info("Wrote %s: %d counties, %.2f MB", OUT_PATH, len(gdf), OUT_PATH.stat().st_size / 1e6)
    return OUT_PATH


def _round_feature(feature: dict) -> dict:
    """Round every coordinate in a (Multi)Polygon feature to 5 decimals."""
    def rnd(x):
        return [rnd(v) for v in x] if isinstance(x[0], list) else [round(x[0], 5), round(x[1], 5)]
    feature["geometry"]["coordinates"] = rnd(feature["geometry"]["coordinates"])
    return feature
