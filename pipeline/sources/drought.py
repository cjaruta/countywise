"""Drought frequency from the U.S. Drought Monitor (UNL / USDA / NOAA).

For every county, the weekly share of its area in each drought category is
available from the USDM data services API, one request per state. We use
categories "cumulatively" (D2 = severe drought or worse) and average the
weekly % of area in D2+ over 2001-2025:

  drought_pct = average % of the county's area in severe-or-worse drought

25 years of weekly maps is about 1,300 weeks; one CSV per state is cached in
data/raw/usdm/. Public domain (please credit the National Drought Mitigation
Center).
"""

import io
import logging
import time

import pandas as pd
import requests
from sqlalchemy import Engine

from pipeline import values as raw
from pipeline.download import RAW_DIR
from pipeline.states import CONUS_STATES

log = logging.getLogger(__name__)

URL = ("https://usdmdataservices.unl.edu/api/CountyStatistics/GetDroughtSeverityStatisticsByAreaPercent"
       "?aoi={state}&startdate=1/1/2001&enddate=12/31/2025&statisticsType=1")
CACHE = RAW_DIR / "usdm"


def fetch_state(state: str) -> pd.DataFrame:
    """Weekly county drought shares for one state (cached CSV)."""
    path = CACHE / f"{state}_2001_2025.csv"
    if not path.exists():
        log.info("Drought Monitor: downloading %s", state)
        resp = requests.get(URL.format(state=state), headers={"Accept": "text/csv"}, timeout=600)
        resp.raise_for_status()
        if not resp.text.startswith("MapDate"):
            raise RuntimeError(f"Unexpected USDM response for {state}: {resp.text[:200]}")
        CACHE.mkdir(parents=True, exist_ok=True)
        path.write_text(resp.text)
        time.sleep(1)  # be polite to a free academic service
    return pd.read_csv(path, dtype={"FIPS": str})


def load(engine: Engine, states: list[str]) -> None:
    """Average % of area in D2+ drought per county."""
    frames = [fetch_state(s) for s in states if s != "DC"]  # DC is not a USDM county
    df = pd.concat(frames)
    df["FIPS"] = df["FIPS"].str.zfill(5)
    raw.save(engine, "drought_pct", df.groupby("FIPS")["D2"].mean())
