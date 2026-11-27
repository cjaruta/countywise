"""Zonal statistics: turn a raster (grid of values) into one number per county.

We use exactextract, which weights every raster cell by the fraction of it that
falls inside the county polygon. That matters for small counties covered by
only a few dozen 4 km cells. Results go into the long table `zonal_values`
(geoid, metric, value); sql/metrics.sql then pivots them into county_metrics.
"""

import logging

import geopandas as gpd
import pandas as pd
import rasterio
from exactextract import exact_extract
from sqlalchemy import Engine, text

from pipeline.states import CONUS_STATES

log = logging.getLogger(__name__)


def counties_for(engine: Engine, states: list[str]) -> gpd.GeoDataFrame:
    """Load the requested states' county polygons from PostGIS."""
    fips = [CONUS_STATES[s] for s in states]
    return gpd.read_postgis(
        "SELECT geoid, geom FROM counties WHERE statefp = ANY(%(f)s) ORDER BY geoid",
        engine, geom_col="geom", params={"f": fips})


def county_means(raster: str, counties: gpd.GeoDataFrame) -> pd.Series:
    """Coverage-weighted mean of the raster for each county, indexed by geoid.

    Counties are reprojected to the raster's CRS first, because exactextract
    compares polygons and cells in the raster's coordinates.
    """
    with rasterio.open(raster) as src:
        crs = src.crs
    polys = counties.to_crs(crs)
    df = exact_extract(raster, polys, "mean", include_cols=["geoid"], output="pandas")
    return df.set_index("geoid")["mean"]


def save(engine: Engine, metric: str, values: pd.Series) -> None:
    """Replace this metric's rows for these counties in zonal_values."""
    rows = [{"g": g, "m": metric, "v": None if pd.isna(v) else float(v)} for g, v in values.items()]
    with engine.begin() as conn:
        conn.execute(text("DELETE FROM zonal_values WHERE metric = :m AND geoid = ANY(:g)"),
                     {"m": metric, "g": list(values.index)})
        conn.execute(text("INSERT INTO zonal_values (geoid, metric, value) VALUES (:g, :m, :v)"), rows)
    missing = values.isna().sum()
    log.info("%s: %d counties (%d with no data), range %.2f to %.2f",
             metric, len(values), missing, values.min(), values.max())


def extract(engine: Engine, states: list[str], raster: str, metric: str, scale: float = 1.0) -> pd.Series:
    """Average `raster` over each county, multiply by `scale` (unit conversion), and save."""
    log.info("Zonal mean of %s -> %s", raster, metric)
    values = county_means(raster, counties_for(engine, states)) * scale
    save(engine, metric, values)
    return values
