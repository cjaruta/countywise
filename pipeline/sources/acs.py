"""American Community Survey 5-year 2020-2024: median home value, table B25077
(criterion 9).

The Census API now requires a key, so we use the "table-based summary file":
one pipe-delimited file per table covering every geography. Public domain.
"""

import pandas as pd
from sqlalchemy import Engine

from pipeline import values as raw
from pipeline.download import RAW_DIR, fetch

URL = ("https://www2.census.gov/programs-surveys/acs/summary_file/2024/table-based-SF/"
       "data/5YRData/acsdt5y2024-b25077.dat")
DAT_PATH = RAW_DIR / "acs" / "acsdt5y2024-b25077.dat"


def download() -> None:
    """Fetch the B25077 table file (18 MB, skipped if cached)."""
    fetch(URL, DAT_PATH)


def load(engine: Engine) -> None:
    """County rows have GEO_ID '0500000US' + 5-digit FIPS.

    ACS marks unavailable estimates with large negative codes (e.g. -666666666),
    so anything not positive becomes "no data".
    """
    df = pd.read_csv(DAT_PATH, sep="|", dtype=str)
    df = df[df["GEO_ID"].str.startswith("0500000US")]
    value = pd.to_numeric(df["B25077_E001"], errors="coerce")
    value.index = df["GEO_ID"].str[-5:]
    raw.save(engine, "home_value", value.where(value > 0))
