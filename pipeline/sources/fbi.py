"""FBI Return A master file -> county violent and property crime rates.

Return A is the FBI's monthly count of "Part I" offenses, one fixed-width line
per police agency (7,385 characters; layout in data/raw/fbi/help/). The FBI
Crime Data Explorer publishes the whole country as one zip per year, so one
download replaces tens of thousands of per-agency API calls.

Crime is reported by agencies, not counties, so we rebuild county totals:
  * Each agency lists its population per county (up to 3 counties), using the
    FBI's own 3-digit county codes, not FIPS. The first county code is the
    agency's home county. (The agency ID, ORI, often holds the same code,
    TN01901 = county 019, but not always: Detroit is MI82349, so the ORI is
    only a fallback when the county field is blank.)
  * To turn FBI county codes into FIPS, we ask the CDE API for every agency's
    location (one request per state, cached) and let PostGIS find which county
    each agency sits in. The most common answer per FBI code wins (sql/crime.sql).
  * Connecticut's 2022 planning regions don't match the old FBI counties, so
    CT agencies are placed by their own location instead.

Years: 2022-2025 are pooled. A county's rate is all offenses in those years
divided by all covered population-years, so a small county where one bad year
doubles the rate is steadier, and a county whose police skipped one year still
gets a rate from the others. 2021 is left out: the FBI's switch to NIBRS left
many agencies unreported that year.

Counted offenses (card 1, "actual offenses"):
  violent  = murder + rape (total) + robbery (total) + aggravated assault
             (gun + knife + other weapon + hands/feet; simple assault excluded)
  property = burglary + larceny-theft + motor vehicle theft
"""

import json
import logging
import os
import time
import zipfile

import pandas as pd
import requests
from dotenv import find_dotenv, load_dotenv
from sqlalchemy import Engine, text

from pipeline.download import RAW_DIR, fetch
from pipeline.sql import run_sql_file
from pipeline.states import CONUS_STATES

log = logging.getLogger(__name__)

YEARS = (2022, 2023, 2024, 2025)
DIR = RAW_DIR / "fbi"


def zip_path(year: int):
    return DIR / f"reta-{year}.zip"


AGENCY_DIR = DIR / "agencies"
SIGNED_URL = "https://cde.ucr.cjis.gov/LATEST/s3/signedurl"   # what the CDE download button calls
API = "https://api.usa.gov/crime/fbi/cde"

# Fixed-width positions (0-based Python slices of the 1-based layout in the PDF).
MONTH0, MONTH_LEN = 305, 590       # January starts at column 306; 12 months of 590 chars
CARD1_TYPE = 9                     # column 315 within a month: 5 = normal return, 2 = adjustment
CARD1 = 157                        # column 463: "actual offenses", 28 fields of 5 digits
POP_FIELDS = (44, 59, 74)          # population 1-3 (9 digits) each followed by a 3-digit county code
VIOLENT = (1, 3, 6, 12, 13, 14, 15)
PROPERTY = (17, 21, 22)
NEG = "}JKLMNOPQR"                 # "overpunch": a trailing } or J-R means negative, last digit 0-9
FBI_STATE = {"NB": "NE"}           # the FBI's own abbreviation for Nebraska


def download() -> None:
    """Fetch each year's national Return A zip (about 6 MB) through a signed link, skipped if cached."""
    for year in YEARS:
        if zip_path(year).exists():
            continue
        key = f"master_files/reta/reta-{year}.zip"
        resp = requests.get(SIGNED_URL, params={"key": key}, timeout=60)
        resp.raise_for_status()
        fetch(resp.json()[key], zip_path(year))


def num(field: str) -> int:
    """Parse a numeric field, including the mainframe "overpunch" negative format."""
    s = field.strip()
    if not s:
        return 0
    if s[-1] in NEG:
        return -int(s[:-1] + str(NEG.index(s[-1])))
    return int(s) if s.isdigit() else 0


def parse_reta(year: int) -> tuple[pd.DataFrame, pd.DataFrame]:
    """One row per CONUS agency (offense totals), plus its population per FBI county code."""
    agencies, pops = [], []
    with zipfile.ZipFile(zip_path(year)) as z, z.open(f"reta-{year}.txt") as f:
        for raw in f:
            line = raw.decode("latin-1")
            ori = line[3:10]
            state = FBI_STATE.get(ori[:2], ori[:2])
            if state not in CONUS_STATES:
                continue
            home = line[53:56] if line[53:56].isdigit() else ori[2:5]
            months = violent = prop = 0
            for m in range(12):
                start = MONTH0 + m * MONTH_LEN
                if line[start + CARD1_TYPE] not in "25":
                    continue
                months += 1
                card = start + CARD1
                field = lambda i: num(line[card + (i - 1) * 5: card + i * 5])
                violent += sum(field(i) for i in VIOLENT)
                prop += sum(field(i) for i in PROPERTY)
            agencies.append({
                "year": year, "ori": ori, "state": state, "code": home, "name": line[120:144].strip(),
                "group_code": line[10:12].strip(),
                "covered_by": line[23:30].strip() or None,
                # 0 for state police and U.S. Park Police: no population of their own.
                "agency_count": line[43],
                "months": months, "violent": violent, "property": prop,
            })
            for p0 in POP_FIELDS:
                pop, code = num(line[p0:p0 + 9]), line[p0 + 9:p0 + 12]
                if pop > 0:
                    pops.append({"year": year, "ori": ori, "code": code if code.isdigit() else home, "pop": pop})
    return pd.DataFrame(agencies), pd.DataFrame(pops)


def agency_points(states: list[str]) -> pd.DataFrame:
    """Every agency's location from the CDE API, one cached request per state."""
    AGENCY_DIR.mkdir(parents=True, exist_ok=True)
    load_dotenv(find_dotenv(usecwd=True))
    key = os.getenv("DATA_GOV_API_KEY")
    rows, used = [], 0
    for st in states:
        path = AGENCY_DIR / f"{st}.json"
        if not path.exists():
            if not key:
                raise RuntimeError("DATA_GOV_API_KEY is not set in .env (see .env.example)")
            for attempt in range(5):
                resp = requests.get(f"{API}/agency/byStateAbbr/{st}", params={"API_KEY": key}, timeout=60)
                used += 1
                if resp.status_code == 429:   # rate limited: wait and retry
                    log.warning("  FBI API rate limit; waiting 60 s")
                    time.sleep(60)
                    continue
                resp.raise_for_status()
                path.write_text(resp.text)
                break
            else:
                raise RuntimeError(f"FBI API kept rate-limiting the {st} agency list")
            time.sleep(1)
        data = json.loads(path.read_text())
        for county_list in data.values():
            for a in county_list:
                if a.get("latitude") is not None and a.get("longitude") is not None:
                    rows.append({"ori": a["ori"][:7], "lon": a["longitude"], "lat": a["latitude"]})
    log.info("FBI agency locations: %d agencies (%d API requests this run)", len(rows), used)
    return pd.DataFrame(rows).drop_duplicates("ori")


def load(engine: Engine) -> None:
    """Parse Return A, fetch agency locations, then aggregate to counties in SQL."""
    parts = [parse_reta(y) for y in YEARS]
    agencies = pd.concat([a for a, _ in parts], ignore_index=True)
    pops = pd.concat([p for _, p in parts], ignore_index=True)
    for y in YEARS:
        a = agencies[agencies.year == y]
        log.info("Return A %d: %d CONUS agencies, %d reported 12 months", y, len(a), (a.months == 12).sum())
    points = agency_points(sorted(CONUS_STATES))
    with engine.begin() as conn:
        for name in ("fbi_reta", "fbi_reta_pop", "fbi_agency_points"):
            conn.execute(text(f"DROP TABLE IF EXISTS {name} CASCADE"))
    agencies.to_sql("fbi_reta", engine, index=False)
    pops.to_sql("fbi_reta_pop", engine, index=False)
    points.to_sql("fbi_agency_points", engine, index=False)
    run_sql_file(engine, "crime.sql")
    with engine.connect() as conn:
        n, rated = conn.execute(text("""
            SELECT count(*) FILTER (WHERE metric = 'crime_coverage_pct'),
                   count(value) FILTER (WHERE metric = 'violent_per_100k')
            FROM raw_values""")).one()
    log.info("Crime: %d counties with agency data, %d with a rate (coverage >= 50%%)", n, rated)
