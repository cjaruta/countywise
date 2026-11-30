"""Farmland value per acre brought forward from 2022 to today.

The county farmland value (nass.py) comes from the 2022 Census of Agriculture, the only free
county-level source. USDA's annual Land Values survey publishes state averages every August, so
each county's 2022 value is multiplied by its state's growth since 2022, the same idea as FHFA
growth for home values.

Source: USDA NASS Quick Stats API (https://quickstats.nass.usda.gov/api), survey item
"AG LAND, INCL BUILDINGS - ASSET VALUE, MEASURED IN $ / ACRE", state level, 2022 onward.
Public domain. Needs a free key (NASS_API_KEY in .env). One request; the answer is cached in
data/raw/nass/, so reruns send nothing.

States the survey does not publish on their own (the six New England states are grouped as
"New England" in the survey) take the U.S. growth.
"""

import json
import logging
import os

import pandas as pd
import requests
from dotenv import find_dotenv, load_dotenv
from sqlalchemy import Engine, text

from pipeline import values as raw
from pipeline.download import RAW_DIR
from pipeline.states import CONUS_STATES

log = logging.getLogger(__name__)

API = "https://quickstats.nass.usda.gov/api/api_GET/"
PATH = RAW_DIR / "nass" / "land_values_state_2022_on.json"
ITEM = "AG LAND, INCL BUILDINGS - ASSET VALUE, MEASURED IN $ / ACRE"
BASE_YEAR = 2022


def download() -> None:
    """Fetch the state and U.S. land value series once (skipped if cached or without a key)."""
    if PATH.exists():
        return
    load_dotenv(find_dotenv(usecwd=True))
    key = os.getenv("NASS_API_KEY")
    if not key:
        log.warning("No NASS_API_KEY in .env; farmland values stay at 2022")
        return
    rows = []
    for level in ("STATE", "NATIONAL"):
        params = {"key": key, "source_desc": "SURVEY", "short_desc": ITEM, "agg_level_desc": level,
                  "reference_period_desc": "YEAR", "year__GE": BASE_YEAR, "format": "JSON"}
        try:
            resp = requests.get(API, params=params, timeout=60)
        except requests.RequestException as exc:   # never let the URL (with the key) reach the log
            raise RuntimeError(f"NASS Quick Stats request failed: {type(exc).__name__}") from None
        if resp.status_code != 200:
            raise RuntimeError(f"NASS Quick Stats returned HTTP {resp.status_code}: {resp.text[:200]}")
        rows += resp.json()["data"]
    PATH.parent.mkdir(parents=True, exist_ok=True)
    PATH.write_text(json.dumps(rows))
    log.info("Saved %s (%d rows)", PATH, len(rows))


def state_growth() -> tuple[dict[str, float], int]:
    """Latest-year value / 2022 value for each state abbreviation, plus the latest year."""
    df = pd.DataFrame(json.loads(PATH.read_text()))
    df["v"] = pd.to_numeric(df["Value"].str.replace(",", ""), errors="coerce")
    df["year"] = df["year"].astype(int)
    df = df.dropna(subset=["v"])
    latest = int(df.year.max())
    wide = df.pivot_table(index="state_alpha", columns="year", values="v", aggfunc="first")
    growth = (wide[latest] / wide[BASE_YEAR]).dropna()
    return growth.to_dict(), latest


def load(engine: Engine) -> None:
    """Save farmland_value_now = 2022 county value x state growth (U.S. growth where none)."""
    if not PATH.exists():
        log.warning("No NASS land value file; skipping farmland trend")
        return
    growth, latest = state_growth()
    us = growth.get("US")
    with engine.connect() as conn:
        rows = conn.execute(text("""SELECT c.geoid, c.state_abbr, r.value FROM counties c
            JOIN raw_values r ON r.geoid = c.geoid AND r.metric = 'farmland_value_acre'""")).all()
    values, from_us = {}, set()
    for g, st, v in rows:
        if v is None:
            continue
        gr = growth.get(st)
        if gr is None:
            gr, _ = us, from_us.add(st)
        values[g] = v * gr
    log.info("Farmland growth %d-%d: U.S. x%.3f; states x%.2f to x%.2f; U.S. growth used for %s",
             BASE_YEAR, latest, us, min(v for k, v in growth.items() if k in CONUS_STATES),
             max(v for k, v in growth.items() if k in CONUS_STATES), sorted(from_us) or "none")
    raw.save(engine, "farmland_value_now", pd.Series(values, dtype=float))
