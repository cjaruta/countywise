"""Satellite-based PM2.5 from WashU's Atmospheric Composition Analysis Group.

"Clean air" had one PM2.5 value per county from County Health Rankings (CDC's estimate, built
on EPA's air-quality model fused with monitors). This adds a second, differently built estimate:
SatPM2.5 V6.GL.03, which combines satellite aerosol measurements (MODIS, MISR, SeaWiFS, VIIRS),
the GEOS-Chem chemistry model, and a neural network calibrated to ground monitors. Both lean on
the same monitors for calibration, so they are not fully independent, but the methods differ.

Source: https://www.satpm.org/v6-gl-03 (Shen et al. 2024, ACS ES&T Air; dust update Zhang et
al. 2025). License CC BY 4.0. North America annual means, 0.01 degree (about 1 km), NetCDF.
satpm.org distributes through Box; Caden downloaded the North America archive by hand and the
2022-2024 annual files were copied into data/raw/acag/.

Metric: pm25_sat = county area mean of the 2022-2024 average (micrograms per m3). Three years
because 2023 was an unusual wildfire-smoke year (Canadian fires) in the Northeast and Midwest.
"""

import logging
import warnings

import numpy as np
import rasterio
from rasterio.windows import from_bounds
from sqlalchemy import Engine

from pipeline import values as raw
from pipeline import zonal
from pipeline.download import RAW_DIR

log = logging.getLogger(__name__)

YEARS = (2022, 2023, 2024)
DIR = RAW_DIR / "acag"
MEAN_TIF = RAW_DIR.parent / "processed" / "pm25_sat_2022_2024.tif"
CONUS = (-125.0, 24.0, -66.5, 49.5)     # lon/lat bounds of the lower 48


def path(year: int):
    return DIR / f"V6GL03.CNNPM25.NA.{year}01-{year}12.nc"


def build_mean() -> None:
    """Average the yearly grids over the lower 48 into one GeoTIFF (cached).

    The NetCDF files carry no CRS (they are plain WGS84 lon/lat), and ocean cells are -999.9
    rather than the declared nodata, so both are fixed here before zonal statistics.
    """
    if MEAN_TIF.exists():
        return
    grids = []
    for year in YEARS:
        with rasterio.open(path(year)) as src:
            win = from_bounds(*CONUS, transform=src.transform).round_offsets().round_lengths()
            a = src.read(1, window=win).astype("float32")
            transform = src.window_transform(win)
        a[(a < 0) | (a > 1000)] = np.nan
        grids.append(a)
        log.info("  PM2.5 %d: mean %.2f over the lower-48 box", year, np.nanmean(a))
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", RuntimeWarning)   # all-ocean cells: mean of nothing = NaN
        mean = np.nanmean(np.stack(grids), axis=0)
    MEAN_TIF.parent.mkdir(parents=True, exist_ok=True)
    with rasterio.open(MEAN_TIF, "w", driver="GTiff", width=mean.shape[1], height=mean.shape[0], count=1,
                       dtype="float32", crs="EPSG:4326", transform=transform, nodata=np.nan, compress="deflate") as dst:
        dst.write(mean, 1)
    log.info("Wrote %s", MEAN_TIF)


def load(engine: Engine, states: list[str]) -> None:
    """Save pm25_sat per county. Skips cleanly if the files are not there."""
    missing = [y for y in YEARS if not path(y).exists()]
    if missing:
        log.warning("SatPM2.5 files missing for %s in %s; clean air uses CHR only", missing, DIR)
        return
    build_mean()
    zonal.extract(engine, states, str(MEAN_TIF), "pm25_sat", by_people=True, keep_area=True)
