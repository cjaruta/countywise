"""Largest towns in each county, from Census population estimates for cities and towns.

Source: Census Bureau, Vintage 2025 subcounty population estimates (sub-est2025.csv),
https://www2.census.gov/programs-surveys/popest/datasets/2020-2025/cities/totals/sub-est2025.csv
Public domain. 7.5 MB, one file for the whole country.

Rows used: summary level 157 (the part of an incorporated city, town, village or borough inside
one county), so a city split across counties counts only its people in each. "Balance of X
County" rows (people outside any incorporated place) are skipped. Where a county has fewer than
two incorporated places (common in New England, where towns are county subdivisions), level 061
county subdivisions (towns, townships) are used too. Census-designated places (unincorporated
communities) are not in this file, so some counties' best-known communities are missing.

Town coordinates (for the Street View link): Census Gazetteer 2024 files for places and county
subdivisions (internal point of each place), public domain, https://www.census.gov/geographies/reference-files/time-series/geo/gazetteer-files.html
"""

import logging
import re

import pandas as pd

from pipeline.download import RAW_DIR, fetch

log = logging.getLogger(__name__)

URL = "https://www2.census.gov/programs-surveys/popest/datasets/2020-2025/cities/totals/sub-est2025.csv"
CSV_PATH = RAW_DIR / "census" / "sub-est2025.csv"
GAZ = "https://www2.census.gov/geo/docs/maps-data/data/gazetteer/2024_Gazetteer/2024_Gaz_{}_national.zip"
GAZ_PLACE = RAW_DIR / "census" / "2024_Gaz_place_national.zip"
GAZ_COUSUB = RAW_DIR / "census" / "2024_Gaz_cousubs_national.zip"
SUFFIX = re.compile(r"\s*\((pt\.|balance)\)|\s+(city|town|village|borough|township|municipality|CDP|plantation|charter township"
                    r"|metropolitan government|unified government|consolidated government|urban county|city and borough"
                    r"|(\w+ )?government)$", re.I)


def download() -> None:
    fetch(URL, CSV_PATH)
    fetch(GAZ.format("place"), GAZ_PLACE)
    fetch(GAZ.format("cousubs"), GAZ_COUSUB)


def _points(path) -> dict[str, tuple[float, float]]:
    """Gazetteer GEOID -> (lat, lng). Column names carry trailing spaces in these files."""
    g = pd.read_csv(path, sep="\t", dtype=str, encoding="latin-1")
    g.columns = [c.strip() for c in g.columns]
    return {r.GEOID.strip(): (float(r.INTPTLAT), float(r.INTPTLONG)) for r in g.itertuples()}


def short_name(name: str) -> str:
    """'Sevierville city' -> 'Sevierville'; 'Nashville-Davidson metropolitan government (balance)' -> 'Nashville-Davidson'."""
    prev = None
    while prev != name:
        prev, name = name, SUFFIX.sub("", name).strip()
    return re.sub(r", [^,]+ County$", "", name)   # 'Lynchburg, Moore County' (consolidated government)


def largest_towns(n: int = 4) -> dict[str, list[list]]:
    """geoid -> [[town, 2025 population, lat, lng], ...], largest first."""
    download()
    df = pd.read_csv(CSV_PATH, encoding="latin-1", dtype=str, usecols=["SUMLEV", "STATE", "COUNTY", "PLACE", "COUSUB", "NAME", "POPESTIMATE2025"])
    df = df[df.SUMLEV.isin(["157", "061"]) & ~df.NAME.str.contains(r"^Balance of|unorganized|Unorganized", regex=True)]
    df["geoid"] = df.STATE.str.zfill(2) + df.COUNTY.str.zfill(3)
    df["pop"] = pd.to_numeric(df.POPESTIMATE2025, errors="coerce").fillna(0).astype(int)
    df = df[df["pop"] > 0]
    place_pts, sub_pts = _points(GAZ_PLACE), _points(GAZ_COUSUB)

    def point(r):
        """Internal point of the town: its place record, or its county subdivision (New England)."""
        key = r.STATE.zfill(2) + r.PLACE.zfill(5) if r.SUMLEV == "157" else r.STATE.zfill(2) + r.COUNTY.zfill(3) + r.COUSUB.zfill(5)
        return (place_pts if r.SUMLEV == "157" else sub_pts).get(key)

    out = {}
    for g, grp in df.groupby("geoid"):
        places_ = grp[grp.SUMLEV == "157"]
        use = places_ if len(places_) >= 2 else grp
        top = use.sort_values("pop", ascending=False).drop_duplicates("NAME").head(n)
        # [name, population, lat, lng]; the point is None when the Gazetteer has no match
        out[g] = [[short_name(r.NAME), int(r.pop), *(point(r) or (None, None))] for r in top.itertuples()]
    log.info("Largest towns: %d counties", len(out))
    return out
