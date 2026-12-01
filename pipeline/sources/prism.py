"""PRISM 1991-2020 climate normals, 800 m.

- Annual precipitation (criterion 3).
- Summer and winter comfort: average daily high in July, average daily low in
  January, and average dew point in July (how muggy summer feels). Monthly normals,
  converted from degrees C to degrees F.

Free to reproduce with attribution: "PRISM Group, Oregon State University,
https://prism.oregonstate.edu".
"""

import logging

from sqlalchemy import Engine

from pipeline import values as raw
from pipeline import zonal
from pipeline.download import RAW_DIR, fetch

log = logging.getLogger(__name__)

BASE = "https://data.prism.oregonstate.edu/normals/us/800m"
MM_PER_INCH = 25.4

# metric -> (PRISM variable, period): "2020" = annual, "202007" = July, "202001" = January.
NORMALS = {
    "precip_in": ("ppt", "2020"),
    "july_high_f": ("tmax", "202007"),
    "jan_low_f": ("tmin", "202001"),
    "july_dewpoint_f": ("tdmean", "202007"),
}


def _name(var: str, period: str) -> str:
    return f"prism_{var}_us_30s_{period}_avg_30y"


def _zip(var: str, period: str):
    return RAW_DIR / "prism" / f"{_name(var, period)}.zip"


def _raster(var: str, period: str) -> str:
    # GDAL can read a file inside a zip directly via the /vsizip/ prefix, so we never unzip.
    return f"/vsizip/{_zip(var, period)}/{_name(var, period)}.tif"


def download() -> None:
    """Fetch the four normals (about 10-20 MB each; skipped if cached)."""
    for var, period in NORMALS.values():
        fetch(f"{BASE}/{var}/monthly/{_name(var, period)}.zip", _zip(var, period))


def load(engine: Engine, states: list[str]) -> None:
    """County means: precipitation in inches, temperatures and dew point in degrees F."""
    # weighted by where people live; whole-county means kept as <metric>_area.
    zonal.extract(engine, states, _raster(*NORMALS["precip_in"]), "precip_in", scale=1 / MM_PER_INCH,
                  by_people=True, keep_area=True)
    for metric in ("july_high_f", "jan_low_f", "july_dewpoint_f"):
        log.info("Zonal mean of %s -> %s (where people live)", _raster(*NORMALS[metric]), metric)
        people, area = zonal.both_means(engine, states, _raster(*NORMALS[metric]))
        raw.save(engine, metric, people * 9 / 5 + 32)
        raw.save(engine, f"{metric}_area", area * 9 / 5 + 32)
