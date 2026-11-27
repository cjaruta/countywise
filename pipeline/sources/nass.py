"""USDA NASS 2022 Census of Agriculture (criteria 9 and 11).

- Farmland value: "AG LAND, INCL BUILDINGS - ASSET VALUE, MEASURED IN $ / ACRE".
- Small farms: number of farms operating 1-179 acres (classes 1.0-9.9,
  10.0-49.9, and 50-179 acres), divided by population in sql/metrics.sql.

The data comes from NASS's daily bulk file `qs.economics_<YYYYMMDD>.txt.gz`
(about 560 MB). Its name changes every day, so we read NASS's datasets page
for the current name. We stream it once and keep only the 2022 county rows we
need in data/processed/nass_county_2022.csv; later runs read that small file.

NASS still reports Connecticut's 8 pre-2022 counties. sql/ct_crosswalk.sql
maps them onto the 9 planning regions by area. Public domain.
"""

import csv
import gzip
import logging
import re

import pandas as pd
import requests
from sqlalchemy import Engine, text

from pipeline.download import RAW_DIR, fetch
from pipeline.sql import run_sql_file

log = logging.getLogger(__name__)

LISTING_URL = "https://www.nass.usda.gov/datasets"
FILE_URL = "https://www.nass.usda.gov/sites/default/files/datasets/{name}"
RAW = RAW_DIR / "nass"
EXTRACT = RAW_DIR.parent / "processed" / "nass_county_2022.csv"

LAND_VALUE = "AG LAND, INCL BUILDINGS - ASSET VALUE, MEASURED IN $ / ACRE"
FARMS = "FARM OPERATIONS - NUMBER OF OPERATIONS"
SMALL_CLASSES = {
    "AREA OPERATED: (1.0 TO 9.9 ACRES)",
    "AREA OPERATED: (10.0 TO 49.9 ACRES)",
    "AREA OPERATED: (50 TO 179 ACRES)",
}

# 2020 Census county boundaries: needed only for Connecticut's old counties.
CB2020_URL = "https://www2.census.gov/geo/tiger/GENZ2020/shp/cb_2020_us_county_500k.zip"
CB2020_PATH = RAW_DIR / "census" / "cb_2020_us_county_500k.zip"


def download() -> None:
    """Get the economics bulk file (any cached date is fine) and the 2020 boundaries."""
    fetch(CB2020_URL, CB2020_PATH)
    if EXTRACT.exists() or list(RAW.glob("qs.economics_*.txt.gz")):
        log.info("Cached: NASS economics file")
        return
    page = requests.get(LISTING_URL, timeout=60).text
    names = sorted(set(re.findall(r"qs\.economics_\d{8}\.txt\.gz", page)))
    if not names:
        raise RuntimeError(f"No qs.economics file listed at {LISTING_URL}; NASS may have moved it")
    fetch(FILE_URL.format(name=names[-1]), RAW / names[-1])


def _to_number(value: str) -> float | None:
    """NASS values look like '7,730'; codes like '(D)' (suppressed) become None."""
    value = value.strip().replace(",", "")
    try:
        return float(value)
    except ValueError:
        return None


def extract() -> pd.DataFrame:
    """Stream the bulk file once; return (geoid, metric, value) for 2022 counties."""
    if EXTRACT.exists():
        return pd.read_csv(EXTRACT, dtype={"geoid": str})
    path = sorted(RAW.glob("qs.economics_*.txt.gz"))[-1]
    log.info("Scanning %s (one-time, a minute or two)", path)
    land, small, suppressed = {}, {}, set()
    with gzip.open(path, "rt", encoding="latin-1") as f:
        for row in csv.DictReader(f, delimiter="\t"):
            if (row["SOURCE_DESC"] != "CENSUS" or row["YEAR"] != "2022"
                    or row["AGG_LEVEL_DESC"] != "COUNTY" or row["COUNTY_CODE"] == "998"):
                continue
            geoid = row["STATE_FIPS_CODE"].zfill(2) + row["COUNTY_CODE"].zfill(3)
            value = _to_number(row["VALUE"])
            if row["SHORT_DESC"] == LAND_VALUE and row["DOMAIN_DESC"] == "TOTAL":
                land[geoid] = value
            elif row["SHORT_DESC"] == FARMS and row["DOMAINCAT_DESC"] in SMALL_CLASSES:
                if value is None:
                    suppressed.add(geoid)
                small[geoid] = small.get(geoid, 0) + (value or 0)
    # A missing size class means no farms of that size; a suppressed one means
    # the true total is unknown, so the county gets "no data".
    rows = [{"geoid": g, "metric": "farmland_value_acre", "value": v} for g, v in land.items()]
    rows += [{"geoid": g, "metric": "small_farms", "value": None if g in suppressed else v}
             for g, v in small.items()]
    df = pd.DataFrame(rows)
    EXTRACT.parent.mkdir(parents=True, exist_ok=True)
    df.to_csv(EXTRACT, index=False)
    log.info("Extracted %d land values, %d small-farm counts (%d suppressed)",
             len(land), len(small), len(suppressed))
    return df


def load(engine: Engine) -> None:
    """Stage NASS values (old CT counties included), then crosswalk into raw_values."""
    df = extract()
    with engine.begin() as conn:
        conn.execute(text("DELETE FROM source_values WHERE metric IN ('farmland_value_acre', 'small_farms')"))
        conn.execute(text("INSERT INTO source_values (geoid, metric, value) VALUES (:geoid, :metric, :value)"),
                     [{**r, "value": None if pd.isna(r["value"]) else r["value"]} for r in df.to_dict("records")])
    crosswalk(engine)


def crosswalk(engine: Engine) -> None:
    """Copy source_values into raw_values, remapping old Connecticut counties."""
    load_ct_old_counties(engine)
    run_sql_file(engine, "ct_crosswalk.sql")


def load_ct_old_counties(engine: Engine) -> None:
    """Load Connecticut's 8 pre-2022 counties (2020 boundaries) for the crosswalk."""
    import geopandas as gpd

    gdf = gpd.read_file(f"zip://{CB2020_PATH}")
    gdf = gdf[gdf["STATEFP"] == "09"].to_crs(4326)
    gdf = gdf.rename(columns={"GEOID": "geoid", "NAME": "name"})[["geoid", "name", "geometry"]]
    gdf = gdf.rename_geometry("geom")
    gdf.to_postgis("ct_old_counties", engine, if_exists="replace", index=False)
