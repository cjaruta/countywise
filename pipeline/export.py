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
       m.land_area_sqmi,
       -- Raw values the click panel shows
       m.ghi_annual, m.ghi_winter, m.frost_free_days, m.precip_in,
       m.pct_lcc_1_3, m.pct_prime, m.pct_gentle_slope, m.relief_m,
       m.density_per_sqmi, m.rucc_2023, m.miles_to_town, m.nearest_town,
       m.pop_change_pct, m.home_value, m.farmland_value_acre, m.loss_rate_pct,
       m.small_farms_per_1k, m.has_income_tax,
       -- 0-100 sub-scores; the browser combines them with the user's weights
       s.solar_score, s.growing_score, s.rain_score, s.soil_score, s.terrain_score,
       s.rural_score, s.remote_score, s.migration_score, s.cost_score, s.hazard_score,
       s.community_score, s.tax_score, s.n_scores,
       c.geom
FROM counties c
JOIN county_metrics m USING (geoid)
LEFT JOIN county_scores s USING (geoid)
WHERE c.statefp = ANY(%(fips)s)
ORDER BY c.geoid
"""

# Decimal places kept per column in the web file (fewer digits = smaller file).
DECIMALS = {"ghi_annual": 2, "ghi_winter": 2, "loss_rate_pct": 3, "precip_in": 1, "pop_change_pct": 1,
            "small_farms_per_1k": 2, "miles_to_town": 1, "land_area_sqmi": 0}


def export(engine: Engine, states: list[str]) -> Path:
    """Export the requested states as one GeoJSON file.

    Coordinates are rounded to 5 decimals (about 1 m), which is far finer than
    a 1:500k source and roughly halves the file size.
    """
    fips = [CONUS_STATES[s] for s in states]
    gdf = gpd.read_postgis(QUERY, engine, geom_col="geom", params={"fips": fips})
    for col in gdf.select_dtypes("float").columns:
        gdf[col] = gdf[col].round(DECIMALS.get(col, 1 if col.endswith("_score") else 0))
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
