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
"""

import logging
import re

import pandas as pd

from pipeline.download import RAW_DIR, fetch

log = logging.getLogger(__name__)

URL = "https://www2.census.gov/programs-surveys/popest/datasets/2020-2025/cities/totals/sub-est2025.csv"
CSV_PATH = RAW_DIR / "census" / "sub-est2025.csv"
SUFFIX = re.compile(r"\s*\((pt\.|balance)\)|\s+(city|town|village|borough|township|municipality|CDP|plantation|charter township"
                    r"|metropolitan government|unified government|consolidated government|urban county|city and borough"
                    r"|(\w+ )?government)$", re.I)


def download() -> None:
    fetch(URL, CSV_PATH)


def short_name(name: str) -> str:
    """'Sevierville city' -> 'Sevierville'; 'Nashville-Davidson metropolitan government (balance)' -> 'Nashville-Davidson'."""
    prev = None
    while prev != name:
        prev, name = name, SUFFIX.sub("", name).strip()
    return re.sub(r", [^,]+ County$", "", name)   # 'Lynchburg, Moore County' (consolidated government)


def largest_towns(n: int = 3) -> dict[str, list[list]]:
    """geoid -> [[town, 2025 population], ...], largest first."""
    download()
    df = pd.read_csv(CSV_PATH, encoding="latin-1", dtype=str, usecols=["SUMLEV", "STATE", "COUNTY", "NAME", "POPESTIMATE2025"])
    df = df[df.SUMLEV.isin(["157", "061"]) & ~df.NAME.str.contains(r"^Balance of|unorganized|Unorganized", regex=True)]
    df["geoid"] = df.STATE.str.zfill(2) + df.COUNTY.str.zfill(3)
    df["pop"] = pd.to_numeric(df.POPESTIMATE2025, errors="coerce").fillna(0).astype(int)
    df = df[df["pop"] > 0]
    out = {}
    for g, grp in df.groupby("geoid"):
        places_ = grp[grp.SUMLEV == "157"]
        use = places_ if len(places_) >= 2 else grp
        top = use.sort_values("pop", ascending=False).drop_duplicates("NAME").head(n)
        out[g] = [[short_name(r.NAME), int(r.pop)] for r in top.itertuples()]
    log.info("Largest towns: %d counties", len(out))
    return out
