"""Zonal statistics: turn a raster (grid of values) into one number per county.

We use exactextract, which weights every raster cell by the fraction of it that
falls inside the county polygon. That matters for small counties covered by
only a few dozen 4 km cells. Results go into `raw_values` via pipeline/values.py.
"""

import logging

import geopandas as gpd
import pandas as pd
import rasterio
from exactextract import exact_extract
from sqlalchemy import Engine

from pipeline import values as raw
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


def extract(engine: Engine, states: list[str], raster: str, metric: str, scale: float = 1.0) -> pd.Series:
    """Average `raster` over each county, multiply by `scale` (unit conversion), and save."""
    log.info("Zonal mean of %s -> %s", raster, metric)
    values = county_means(raster, counties_for(engine, states)) * scale
    raw.save(engine, metric, values)
    return values
