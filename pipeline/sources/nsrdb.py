"""NSRDB PSM v3 multi-year (1998-2016) GHI rasters, about 4 km (criterion 1).

NREL (now NLR) removed its GIS download pages, so we fetch the original zip
from a pinned Internet Archive snapshot and verify its SHA-256.

Units differ between the files:
- Monthly rasters: mean irradiance in W/m2. x 24 h / 1000 = kWh/m2/day.
- Annual raster: already kWh/m2/day (its metadata says "per year"; the values,
  e.g. 4.44 in east Tennessee, show that is a typo).
"""

import hashlib
import json
import logging

from sqlalchemy import Engine

from pipeline import zonal
from pipeline.download import RAW_DIR, fetch

log = logging.getLogger(__name__)

URL = ("https://web.archive.org/web/20201017065555id_/"
       "https://www.nrel.gov/gis/assets/data/nsrdbv3_ghi.zip")
SHA256 = "55531ec07a5f4c47c0c8fe74407f71ca4733fa221c843063b13c9c1f93bca4fc"
ZIP_PATH = RAW_DIR / "nsrdb" / "nsrdbv3_ghi.zip"
INNER = f"/vsizip/{ZIP_PATH}/nsrdbv3_ghi"

ANNUAL = f"{INNER}/Annual GHI/nsrdb3_ghi.tif"
MONTHLY = {m: f"{INNER}/Monthly GHI/ghi_{m}.tif" for m in ("dec", "jan", "feb")}
W_PER_M2_TO_KWH_PER_DAY = 24 / 1000

# NASA POWER spot checks: an independent satellite product to catch unit or
# alignment mistakes. Points sit inside the named county. Cached as JSON.
POWER_DIR = RAW_DIR / "nasa_power"
POWER_URL = ("https://power.larc.nasa.gov/api/temporal/climatology/point"
             "?parameters=ALLSKY_SFC_SW_DWN&community=RE&longitude={lon}&latitude={lat}&format=JSON")
SPOT_POINTS = {
    "47155": (-83.52, 35.78),   # Sevier County, TN
    "47157": (-89.90, 35.18),   # Shelby County, TN
    "04013": (-112.49, 33.35),  # Maricopa County, AZ
    "23029": (-67.65, 44.95),   # Washington County, ME
    "53033": (-121.84, 47.49),  # King County, WA
}


def download() -> None:
    """Fetch the archived zip (skipped if cached), verify it, and cache POWER spot values."""
    fetch(URL, ZIP_PATH)
    digest = hashlib.sha256(ZIP_PATH.read_bytes()).hexdigest()
    if digest != SHA256:
        raise RuntimeError(f"{ZIP_PATH} checksum mismatch ({digest}); delete it and re-run")
    for geoid, (lon, lat) in SPOT_POINTS.items():
        fetch(POWER_URL.format(lon=lon, lat=lat), POWER_DIR / f"{geoid}.json")


def power_annual_ghi(geoid: str) -> float | None:
    """NASA POWER annual GHI (kWh/m2/day) at the cached spot point, if we have it."""
    path = POWER_DIR / f"{geoid}.json"
    if not path.exists():
        return None
    data = json.loads(path.read_text())
    return data["properties"]["parameter"]["ALLSKY_SFC_SW_DWN"]["ANN"]


def load(engine: Engine, states: list[str]) -> None:
    """County means of annual GHI and of Dec, Jan, Feb GHI (winter is combined in SQL)."""
    zonal.extract(engine, states, ANNUAL, "ghi_annual", by_people=True, keep_area=True)
    for month, path in MONTHLY.items():
        zonal.extract(engine, states, path, f"ghi_{month}", scale=W_PER_M2_TO_KWH_PER_DAY, by_people=True)
