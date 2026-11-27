"""FEMA National Risk Index v1.20, December 2025 (criterion 10).

We use the expected annual BUILDING loss rate: expected yearly building losses
from 18 natural hazards divided by the value of buildings in the county. It
answers "what share of my buildings' value do hazards destroy per year here?"
without the urban bias of FEMA's dollar-based composite score.

FEMA retired the NRI web app in 2025 and moved the data to OpenFEMA. Their
firewall rejects browser-like User-Agents but accepts plain clients, so we use
requests' default. Public domain.
"""

import io
import zipfile

import pandas as pd
from sqlalchemy import Engine

from pipeline import values as raw
from pipeline.download import RAW_DIR, fetch

URL = "https://www.fema.gov/about/reports-and-data/openfema/nri/v120/NRI_Table_Counties.zip"
ZIP_PATH = RAW_DIR / "fema" / "NRI_Table_Counties_v120.zip"


def download() -> None:
    """Fetch the county table (25 MB, skipped if cached)."""
    fetch(URL, ZIP_PATH)


def load(engine: Engine) -> None:
    """Loss rate in percent of building value per year."""
    with zipfile.ZipFile(ZIP_PATH) as z:
        df = pd.read_csv(io.BytesIO(z.read("NRI_Table_Counties.csv")),
                         dtype={"STCOFIPS": str}, usecols=["STCOFIPS", "EAL_VALB", "BUILDVALUE"])
    df = df.set_index(df["STCOFIPS"].str.zfill(5))
    rate = df["EAL_VALB"] / df["BUILDVALUE"].where(df["BUILDVALUE"] > 0) * 100
    raw.save(engine, "loss_rate_pct", rate)
