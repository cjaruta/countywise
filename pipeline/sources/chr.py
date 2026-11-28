"""County Health Rankings & Roadmaps 2025 analytic data (University of
Wisconsin Population Health Institute). Free to use with attribution.

One national CSV; the second header row holds variable codes.
  v004 Primary care physicians per person      -> primary_care_per_100k (x 100,000)
  v166 Broadband access (share of households)  -> pct_broadband (x 100)
  v125 Air pollution, fine particulate matter  -> pm25 (micrograms per m3, annual mean)
  v124 Drinking water violations (0/1)          -> water_violation (1 = health-based violation)
Connecticut appears under both old counties and new planning regions; only
codes that match our counties are kept.
"""

import pandas as pd
from sqlalchemy import Engine

from pipeline import values as raw
from pipeline.download import RAW_DIR, fetch

URL = "https://www.countyhealthrankings.org/sites/default/files/media/document/analytic_data2025.csv"
CSV_PATH = RAW_DIR / "chr" / "analytic_data2025.csv"

MEASURES = {  # code -> (metric, multiplier)
    "v004_rawvalue": ("primary_care_per_100k", 100_000),
    "v166_rawvalue": ("pct_broadband", 100),
    "v125_rawvalue": ("pm25", 1),
    "v124_rawvalue": ("water_violation", 1),
}


def download() -> None:
    """Fetch the 2025 analytic data CSV (13 MB, skipped if cached)."""
    fetch(URL, CSV_PATH)


def load(engine: Engine) -> None:
    """County rows only (countycode 000 = state or national totals)."""
    df = pd.read_csv(CSV_PATH, skiprows=[0], dtype={"fipscode": str, "countycode": str},
                     encoding="latin-1", low_memory=False)
    df = df[df["countycode"] != "000"]
    df = df.set_index(df["fipscode"].str.zfill(5))
    for code, (metric, mult) in MEASURES.items():
        raw.save(engine, metric, pd.to_numeric(df[code], errors="coerce") * mult)
