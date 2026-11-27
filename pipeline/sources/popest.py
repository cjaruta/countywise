"""Census Population Estimates, vintage 2025 (criteria 6 and 8, and the
denominator for farms per 1,000 residents in criterion 11).

One row per county: the April 2020 estimates base and July estimates for
2020-2025. Public domain.
"""

import pandas as pd
from sqlalchemy import Engine

from pipeline import values as raw
from pipeline.download import RAW_DIR, fetch

URL = "https://www2.census.gov/programs-surveys/popest/datasets/2020-2025/counties/totals/co-est2025-alldata.csv"
CSV_PATH = RAW_DIR / "census" / "co-est2025-alldata.csv"


def download() -> None:
    """Fetch the county totals file (2 MB, skipped if cached)."""
    fetch(URL, CSV_PATH)


def read() -> pd.DataFrame:
    """County rows only (SUMLEV 050; 040 rows are state totals), indexed by geoid."""
    # Census CSVs use Latin-1 for accented names like "Doña Ana".
    df = pd.read_csv(CSV_PATH, encoding="latin-1", dtype={"STATE": str, "COUNTY": str, "SUMLEV": str})
    df = df[df["SUMLEV"] == "050"].copy()
    df.index = df["STATE"].str.zfill(2) + df["COUNTY"].str.zfill(3)
    return df


def load(engine: Engine) -> None:
    """Save 2025 population and % change since the April 2020 base."""
    df = read()
    raw.save(engine, "pop_2025", df["POPESTIMATE2025"].astype(float))
    change = (df["POPESTIMATE2025"] / df["ESTIMATESBASE2020"] - 1) * 100
    raw.save(engine, "pop_change_pct", change)
