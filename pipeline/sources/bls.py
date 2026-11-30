"""BLS Local Area Unemployment Statistics (LAUS): current county unemployment.

The 2025 annual-average unemployment rate for every county, from the BLS Public
Data API v2 (series LAUCN<FIPS>0000000003). Public domain. It is more current than
the ACS 2020-2024 average (acs.py) and is the official county figure; the app blends
both. bls.gov's file downloads refuse scripts (403), but the API is open.

Quota: with a free key (BLS_API_KEY in .env; register at
https://data.bls.gov/registrationEngine/) the API allows 500 requests a day of 50
series each, so all ~3,100 counties take about 63 requests. Each batch's answer is
cached in data/raw/bls/, so a rerun sends nothing. Without a key the API allows only
25 requests a day of 25 series; the loader then stops after today's share and picks
up where it left off on the next run (like the ORS drive times).
"""

import json
import logging
import os
import time

import requests
from dotenv import find_dotenv, load_dotenv
from sqlalchemy import Engine, text

from pipeline import values as raw
from pipeline.download import RAW_DIR

log = logging.getLogger(__name__)

API = "https://api.bls.gov/publicAPI/v2/timeseries/data/"
DIR = RAW_DIR / "bls"
YEAR = 2025
NO_KEY_DAILY = 20          # stay under the keyless limit of 25 requests a day


def series_id(geoid: str) -> str:
    return f"LAUCN{geoid}0000000003"   # 03 = unemployment rate


def _batches(geoids: list[str], size: int) -> list[list[str]]:
    return [geoids[i:i + size] for i in range(0, len(geoids), size)]


def fetch_rates(geoids: list[str]) -> dict[str, float]:
    """Annual-average unemployment rate per county; cached batch by batch."""
    load_dotenv(find_dotenv(usecwd=True))
    key = os.getenv("BLS_API_KEY")
    size = 50 if key else 25
    DIR.mkdir(parents=True, exist_ok=True)
    rates, sent = {}, 0
    for i, batch in enumerate(_batches(sorted(geoids), size)):
        path = DIR / f"laus_{YEAR}_{size}_{i:03d}.json"
        if not path.exists():
            if not key and sent >= NO_KEY_DAILY:
                log.warning("BLS: no BLS_API_KEY, stopping after %d requests today; rerun tomorrow to continue", sent)
                break
            body = {"seriesid": [series_id(g) for g in batch], "startyear": str(YEAR), "endyear": str(YEAR),
                    "annualaverage": True}
            if key:
                body["registrationkey"] = key
            resp = requests.post(API, json=body, timeout=120)
            sent += 1
            resp.raise_for_status()
            data = resp.json()
            if data.get("status") != "REQUEST_SUCCEEDED":
                raise RuntimeError(f"BLS API: {data.get('status')} {data.get('message')}")
            path.write_text(json.dumps(data))
            time.sleep(0.5)
        for s in json.loads(path.read_text())["Results"]["series"]:
            annual = [d for d in s["data"] if d["period"] == "M13" and d["year"] == str(YEAR)]
            if annual and annual[0]["value"] not in ("-", ""):
                rates[s["seriesID"][5:10]] = float(annual[0]["value"])
    log.info("BLS LAUS %d: %d county rates (%d API requests this run%s)", YEAR, len(rates), sent,
             "" if key else ", no key")
    return rates


def load(engine: Engine) -> None:
    """Save the 2025 annual unemployment rate as unemployment_bls."""
    with engine.connect() as conn:
        geoids = conn.execute(text("SELECT geoid FROM counties")).scalars().all()
    rates = fetch_rates(list(geoids))
    import pandas as pd
    raw.save(engine, "unemployment_bls", pd.Series(rates, dtype=float))
