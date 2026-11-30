"""Broadband availability from the FCC National Broadband Map.

"Internet access" had only the share of households that pay for broadband (County Health
Rankings, from ACS). That measures adoption: a low-income county with fiber past every house
can look worse than a county where half the homes have no good option. The FCC map says what
providers report they can deliver at each home, which is what someone moving there cares about.

Source: FCC Broadband Data Collection, "Fixed Broadband Summary by Geography", June 2026 data
(released Nov 24, 2026), https://broadbandmap.fcc.gov/data-download. U.S. government data.
broadbandmap.fcc.gov refuses scripts, so the zip is downloaded by hand into data/raw/fcc/
(any bdc_us_fixed_broadband_summary_by_geography_*.zip; the newest wins).

Rows used: all areas ("Total"), geography County, residential units ("R"):
  - "Any Terrestrial" at 100/20 Mbps -> pct_bb_100_20 (wired or fixed wireless; satellite is left
    out because low-orbit satellite is reported as available nearly everywhere, 99.99%).
  - "Fiber" at 100/20 Mbps -> pct_fiber.
Values are shares of units (0-1); stored as percents. The FCC file still lists Connecticut's 8
old counties, so values go through source_values and the area crosswalk (sql/ct_crosswalk.sql).
"""

import logging
import zipfile

import pandas as pd
from sqlalchemy import text

from pipeline.download import RAW_DIR
from pipeline.sources import nass

log = logging.getLogger(__name__)

DIR = RAW_DIR / "fcc"
TECH = {"Any Terrestrial": "pct_bb_100_20", "Fiber": "pct_fiber"}


def latest_zip():
    """The newest hand-downloaded summary zip, or None."""
    files = sorted(DIR.glob("bdc_us_fixed_broadband_summary_by_geography_*.zip"), key=lambda p: p.stat().st_mtime)
    return files[-1] if files else None


def load(engine) -> None:
    """Save pct_bb_100_20 and pct_fiber per county (0-100). Skips cleanly without the file."""
    path = latest_zip()
    if path is None:
        log.warning("No FCC broadband summary in %s; internet access uses subscriptions only", DIR)
        return
    with zipfile.ZipFile(path) as z, z.open(z.namelist()[0]) as f:
        df = pd.read_csv(f, dtype={"geography_id": str},
                         usecols=["area_data_type", "geography_type", "geography_id", "biz_res", "technology", "speed_100_20"])
    df = df[(df.area_data_type == "Total") & (df.geography_type == "County") & (df.biz_res == "R")
            & df.technology.isin(TECH)]
    df["geoid"] = df.geography_id.str.zfill(5)
    log.info("FCC broadband (%s): %d county rows", path.name, len(df))
    rows = [{"g": r.geoid, "m": TECH[r.technology], "v": float(r.speed_100_20) * 100} for r in df.itertuples()]
    with engine.begin() as conn:
        conn.execute(text("DELETE FROM source_values WHERE metric = ANY(:m)"), {"m": list(TECH.values())})
        conn.execute(text("INSERT INTO source_values (geoid, metric, value) VALUES (:g, :m, :v)"), rows)
    nass.crosswalk(engine)
