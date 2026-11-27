"""Remoteness (criterion 7): distance to the nearest town of 10,000+ people.

"Town" = a 2020 Census urban area with at least 10,000 residents. Urban areas
are the actual built-up footprint of a place, so they work the same everywhere,
including New England, where most towns are county subdivisions rather than
incorporated places (an incorporated-place list would miss e.g. Londonderry, NH).

"From where?" = every point of a 5 km grid laid over the county; the county's
value is the median distance, i.e. how far a typical spot is from town. (The
county's center of population is a poor choice: it sits in the main town, so
most counties would read "0 miles".) Distance is to the nearest EDGE of the
urban area. The 2020 center of population is still used to name the nearest
town for display. See sql/remoteness.sql.
Public domain.
"""

import logging

import geopandas as gpd
import pandas as pd
from sqlalchemy import Engine, text

from pipeline.download import RAW_DIR, fetch
from pipeline.sql import run_sql_file

log = logging.getLogger(__name__)

UA_SHAPES_URL = "https://www2.census.gov/geo/tiger/GENZ2020/shp/cb_2020_us_ua20_500k.zip"
UA_SHAPES = RAW_DIR / "census" / "cb_2020_us_ua20_500k.zip"
UA_LIST_URL = "https://www2.census.gov/geo/docs/reference/ua/2020_Census_ua_list_all.xlsx"
UA_LIST = RAW_DIR / "census" / "2020_Census_ua_list_all.xlsx"
POPCENTER_URL = "https://www2.census.gov/geo/docs/reference/cenpop2020/county/CenPop2020_Mean_CO.txt"
POPCENTER = RAW_DIR / "census" / "CenPop2020_Mean_CO.txt"

MIN_POP = 10_000
OUT_OF_SCOPE = (", AK", ", HI", ", PR")  # urban area names end with their state(s)


def download() -> None:
    """Fetch urban area shapes, their populations, and county population centers."""
    fetch(UA_SHAPES_URL, UA_SHAPES)
    fetch(UA_LIST_URL, UA_LIST)
    fetch(POPCENTER_URL, POPCENTER)


def load_towns(engine: Engine) -> None:
    """All lower-48 urban areas of 10k+ (national, so towns across state lines count)."""
    shapes = gpd.read_file(f"zip://{UA_SHAPES}")[["UACE20", "NAME20", "geometry"]]
    pops = pd.read_excel(UA_LIST, dtype={"UACE": str})[["UACE", "POP"]]
    pops["UACE"] = pops["UACE"].str.zfill(5)
    towns = shapes.merge(pops, left_on="UACE20", right_on="UACE")
    towns = towns[(towns["POP"] >= MIN_POP) & ~towns["NAME20"].str.endswith(OUT_OF_SCOPE)]
    towns = towns.rename(columns={"UACE20": "uace", "NAME20": "name", "POP": "pop"})
    towns = towns[["uace", "name", "pop", "geometry"]].to_crs(4326).rename_geometry("geom")
    towns.to_postgis("towns", engine, if_exists="replace", index=False)
    with engine.begin() as conn:
        conn.execute(text("CREATE INDEX IF NOT EXISTS towns_geom_idx ON towns USING gist (geom)"))
    log.info("Loaded %d urban areas of %d+ people", len(towns), MIN_POP)


def load_popcenters(engine: Engine) -> None:
    """County 2020 mean centers of population as points."""
    df = pd.read_csv(POPCENTER, dtype={"STATEFP": str, "COUNTYFP": str}, encoding="utf-8-sig")
    df["geoid"] = df["STATEFP"] + df["COUNTYFP"]
    gdf = gpd.GeoDataFrame(df[["geoid"]], geometry=gpd.points_from_xy(df["LONGITUDE"], df["LATITUDE"]),
                           crs=4326).rename_geometry("geom")
    gdf.to_postgis("county_popcenters", engine, if_exists="replace", index=False)


def load(engine: Engine) -> None:
    """Load towns and population centers, then compute distances in SQL."""
    load_towns(engine)
    load_popcenters(engine)
    run_sql_file(engine, "remoteness.sql")
