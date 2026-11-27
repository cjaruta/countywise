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
       c.geom
FROM counties c
JOIN county_metrics m USING (geoid)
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
