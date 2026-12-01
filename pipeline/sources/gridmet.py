"""Frost-free days (criterion 2), computed from gridMET daily minimum temperature.

No agency publishes a downloadable gridded frost-free-days map, so we compute it.
For every 4 km grid cell and every year 1991-2020:

    last spring freeze = last day before mid-July with min temp <= 32 F (0 C)
    first fall freeze  = first day from mid-July on with min temp <= 32 F
    frost-free days    = days strictly between the two

A cell that never freezes gets the whole year. The 30 yearly values are reduced
to their median, which matches NOAA's "50% probability" growing season. The
result is one national GeoTIFF, cached in data/processed/ and reused by every
state run; counties then get a coverage-weighted mean like any other raster.

gridMET is public domain (CC0). Citation: Abatzoglou, J.T. (2013), Int. J.
Climatology 33, 121-131.
"""

import logging
import time
import warnings

import numpy as np
import rasterio
import xarray as xr
from rasterio.transform import from_origin
from sqlalchemy import Engine

from pipeline import zonal
from pipeline.download import RAW_DIR, fetch

log = logging.getLogger(__name__)

YEARS = range(1991, 2021)
URL = "https://www.northwestknowledge.net/metdata/data/tmmn_{year}.nc"
RAW = RAW_DIR / "gridmet"
OUT = RAW_DIR.parent / "processed" / "frost_free_days_1991_2020.tif"

FREEZE_K = 273.15 + 0.01   # 32 F in kelvin; tiny tolerance for 0.1 K data packing
SPLIT_DOY = 196            # July 15 (day index 195 is the last "spring" day)


def download() -> None:
    """Fetch the 30 yearly tmmn files, about 4.1 GB (each skipped if cached)."""
    for year in YEARS:
        fetch(URL.format(year=year), RAW / f"tmmn_{year}.nc")


def frost_free_days(tmin: np.ndarray) -> np.ndarray:
    """Frost-free days for one year. tmin is (day, lat, lon) in kelvin.

    Returns a float32 (lat, lon) grid, NaN where there is no data (ocean).
    """
    ndays = tmin.shape[0]
    freeze = tmin <= FREEZE_K
    spring, fall = freeze[:SPLIT_DOY], freeze[SPLIT_DOY:]

    # Last spring freeze: flip the spring days so argmax finds the *last* True.
    any_spring = spring.any(axis=0)
    last_spring = np.where(any_spring, SPLIT_DOY - 1 - spring[::-1].argmax(axis=0), -1)
    # First fall freeze: argmax finds the first True.
    any_fall = fall.any(axis=0)
    first_fall = np.where(any_fall, SPLIT_DOY + fall.argmax(axis=0), ndays)

    ffd = (first_fall - last_spring - 1).astype(np.float32)
    ffd[np.isnan(tmin).all(axis=0)] = np.nan
    return ffd


def build_raster() -> None:
    """Compute the 30-year median frost-free days grid and save it as a GeoTIFF."""
    if OUT.exists():
        log.info("Cached: %s", OUT)
        return
    yearly = []
    for year in YEARS:
        start = time.perf_counter()
        with xr.open_dataset(RAW / f"tmmn_{year}.nc") as ds:
            da = ds["air_temperature"]
            lat, lon = ds["lat"].values, ds["lon"].values
            tmin = da.values.astype(np.float32)
        ffd = frost_free_days(tmin)
        yearly.append(ffd)
        log.info("  %d: median cell %.0f days (%.1fs)", year, np.nanmedian(ffd), time.perf_counter() - start)
    with warnings.catch_warnings():
        # Ocean cells are NaN in every year; their median is NaN, as intended.
        warnings.simplefilter("ignore", RuntimeWarning)
        median = np.nanmedian(np.stack(yearly), axis=0).astype(np.float32)

    # gridMET coordinates are cell centers on a regular 1/24 degree grid, north to south.
    res = float(lon[1] - lon[0])
    transform = from_origin(lon[0] - res / 2, lat[0] + res / 2, res, res)
    OUT.parent.mkdir(parents=True, exist_ok=True)
    with rasterio.open(OUT, "w", driver="GTiff", height=median.shape[0], width=median.shape[1],
                       count=1, dtype="float32", crs="EPSG:4326", transform=transform,
                       nodata=np.nan, compress="deflate") as dst:
        dst.write(np.where(np.isnan(median), np.nan, median), 1)
    log.info("Wrote %s", OUT)


def load(engine: Engine, states: list[str]) -> None:
    """Build the national grid if needed, then average it over each county."""
    build_raster()
    zonal.extract(engine, states, str(OUT), "frost_free_days", by_people=True, keep_area=True)
