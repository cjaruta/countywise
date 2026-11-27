"""PRISM 1991-2020 annual precipitation normal, 800 m (criterion 3).

Free to reproduce with attribution: "PRISM Group, Oregon State University,
https://prism.oregonstate.edu".
"""

from sqlalchemy import Engine

from pipeline import zonal
from pipeline.download import RAW_DIR, fetch

NAME = "prism_ppt_us_30s_2020_avg_30y"
URL = f"https://data.prism.oregonstate.edu/normals/us/800m/ppt/monthly/{NAME}.zip"
ZIP_PATH = RAW_DIR / "prism" / f"{NAME}.zip"
# GDAL can read a file inside a zip directly via the /vsizip/ prefix, so we never unzip.
RASTER = f"/vsizip/{ZIP_PATH}/{NAME}.tif"

MM_PER_INCH = 25.4


def download() -> None:
    """Fetch the annual precipitation normal (skipped if cached)."""
    fetch(URL, ZIP_PATH)


def load(engine: Engine, states: list[str]) -> None:
    """County mean annual precipitation, converted from millimeters to inches."""
    zonal.extract(engine, states, RASTER, "precip_in", scale=1 / MM_PER_INCH)
