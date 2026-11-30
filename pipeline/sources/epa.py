"""Drinking water: share of people served by systems with a health-based violation.

Source: EPA ECHO Safe Drinking Water Act downloads (SDWIS), latest quarterly snapshot
(https://echo.epa.gov/files/echodownloads/SDWA_latest_downloads.zip, about 560 MB zipped,
public domain).

The County Health Rankings measure we already had (chr.py) is yes/no: did any system in the
county have a health-based violation in one year. That treats a county where one small
trailer park's system slipped the same as one where the main city system did. This measure
weighs by people:

    % of people served by active community water systems (homes, not schools or campgrounds)
    whose system had a health-based violation (a contaminant over its limit, or a required
    treatment step missed) at any time 2023-2025.

A system serving several counties has its population split evenly across them (the data
lists the counties a system serves, not how many people in each). People on private wells
(about 1 in 8 Americans, many rural) are not covered by SDWIS at all.

Independent cities (Virginia's 38, Carson City NV, Baltimore, St. Louis) are listed by EPA as
cities served, not counties, so a "city served" whose name matches an independent city is
counted for it. Connecticut systems still list the old counties; values go through
source_values and the area crosswalk (sql/ct_crosswalk.sql), like soil and farm data.

The 4 GB violations table is streamed once; the list of violating systems is cached in
data/processed/.
"""

import logging
import zipfile

import pandas as pd
from sqlalchemy import Engine, text

from pipeline.download import RAW_DIR, fetch
from pipeline.sources import nass
from pipeline.states import CONUS_STATES

log = logging.getLogger(__name__)

URL = "https://echo.epa.gov/files/echodownloads/SDWA_latest_downloads.zip"
ZIP = RAW_DIR / "epa" / "SDWA_latest_downloads.zip"
VIOLATORS = RAW_DIR.parent / "processed" / "epa_health_violators_2023_2025.csv"
START, END = pd.Timestamp("2023-01-01"), pd.Timestamp("2025-12-31")


def download() -> None:
    """Fetch the SDWA bulk download (skipped if cached)."""
    fetch(URL, ZIP)


def health_violators() -> set[str]:
    """PWSIDs with a health-based violation whose noncompliance period overlaps 2023-2025 (cached)."""
    if VIOLATORS.exists():
        return set(pd.read_csv(VIOLATORS, dtype=str)["PWSID"])
    cols = ["PWSID", "IS_HEALTH_BASED_IND", "NON_COMPL_PER_BEGIN_DATE", "NON_COMPL_PER_END_DATE"]
    found: set[str] = set()
    with zipfile.ZipFile(ZIP) as z, z.open("SDWA_VIOLATIONS_ENFORCEMENT.csv") as f:
        for i, chunk in enumerate(pd.read_csv(f, usecols=cols, dtype=str, chunksize=1_000_000)):
            hb = chunk[chunk["IS_HEALTH_BASED_IND"] == "Y"]
            begin = pd.to_datetime(hb["NON_COMPL_PER_BEGIN_DATE"], format="%m/%d/%Y", errors="coerce")
            end = pd.to_datetime(hb["NON_COMPL_PER_END_DATE"], format="%m/%d/%Y", errors="coerce")
            overlap = (begin <= END) & (end.isna() | (end >= START))   # open-ended = still in violation
            found |= set(hb.loc[overlap, "PWSID"])
            if i % 5 == 0:
                log.info("  EPA violations: %d million rows read, %d systems so far", i + 1, len(found))
    VIOLATORS.parent.mkdir(parents=True, exist_ok=True)
    pd.DataFrame({"PWSID": sorted(found)}).to_csv(VIOLATORS, index=False)
    return found


def load(engine: Engine) -> None:
    """Save pct_pop_water_violation per county (0-100)."""
    with zipfile.ZipFile(ZIP) as z:
        pws = pd.read_csv(z.open("SDWA_PUB_WATER_SYSTEMS.csv"), dtype=str,
                          usecols=["PWSID", "PWS_ACTIVITY_CODE", "PWS_TYPE_CODE", "POPULATION_SERVED_COUNT"])
        geo = pd.read_csv(z.open("SDWA_GEOGRAPHIC_AREAS.csv"), dtype=str,
                          usecols=["PWSID", "AREA_TYPE_CODE", "ANSI_ENTITY_CODE", "CITY_SERVED"])
    cws = pws[(pws.PWS_TYPE_CODE == "CWS") & (pws.PWS_ACTIVITY_CODE == "A")].drop_duplicates("PWSID").copy()
    cws["pop"] = pd.to_numeric(cws.POPULATION_SERVED_COUNT, errors="coerce").fillna(0)
    cws["violation"] = cws.PWSID.isin(health_violators())

    # Counties served: state from the PWSID's two letters, county from the ANSI (FIPS) code.
    cn = geo[(geo.AREA_TYPE_CODE == "CN") & geo.ANSI_ENTITY_CODE.notna()].copy()
    cn["state"] = cn.PWSID.str[:2]
    cn = cn[cn.state.isin(CONUS_STATES)]
    cn["geoid"] = cn.state.map(CONUS_STATES) + cn.ANSI_ENTITY_CODE.str.zfill(3)
    # Independent cities (county codes 510+ in VA, NV, MD, MO) appear as cities served.
    with engine.connect() as conn:
        cities = conn.execute(text("""SELECT state_abbr, upper(name), geoid FROM counties
            WHERE substr(geoid, 3, 3)::int >= 510 AND state_abbr IN ('VA', 'NV', 'MD', 'MO')""")).all()
    city_geoid = {(st, nm): g for st, nm, g in cities} | {(st, f"{nm} CITY"): g for st, nm, g in cities}   # "RICHMOND CITY"
    ct = geo[geo.AREA_TYPE_CODE == "CT"].copy()
    ct["state"] = ct.PWSID.str[:2]
    ct["geoid"] = [city_geoid.get((st, str(c).upper().strip())) for st, c in zip(ct.state, ct.CITY_SERVED)]
    ct = ct[ct.geoid.notna()]
    cn = pd.concat([cn[["PWSID", "geoid"]], ct[["PWSID", "geoid"]]]).drop_duplicates(["PWSID", "geoid"])
    cn["n_counties"] = cn.groupby("PWSID")["geoid"].transform("count")
    served = cn.merge(cws[["PWSID", "pop", "violation"]], on="PWSID")
    served["share"] = served["pop"] / served["n_counties"]

    county = served.groupby("geoid").agg(total=("share", "sum"),
                                         bad=("share", lambda s: s[served.loc[s.index, "violation"]].sum()))
    county = county[county.total > 0]
    pct = county.bad / county.total * 100
    with engine.connect() as conn:
        known = set(conn.execute(text("SELECT geoid FROM counties")).scalars())
    # Stage in source_values so old Connecticut county codes are crosswalked to planning regions.
    with engine.begin() as conn:
        conn.execute(text("DELETE FROM source_values WHERE metric = 'pct_pop_water_violation'"))
        conn.execute(text("INSERT INTO source_values (geoid, metric, value) VALUES (:g, 'pct_pop_water_violation', :v)"),
                     [{"g": g, "v": float(v)} for g, v in pct.items()])
    log.info("EPA SDWIS: %d active community systems (%d with a 2023-2025 health-based violation); "
             "%d of %d counties covered; %.1f%% of people served are on a system with a violation",
             len(cws), cws.violation.sum(), len(set(pct.index) & known), len(known),
             served.loc[served.violation, "share"].sum() / served["share"].sum() * 100)
    nass.crosswalk(engine)
