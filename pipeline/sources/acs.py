"""American Community Survey 5-year 2020-2024, county level.

The Census API now requires a key, so we use the "table-based summary files":
one pipe-delimited file per table covering every geography (columns like
B25077_E001 = estimate 1). County rows have GEO_ID "0500000US" + 5-digit FIPS.
ACS marks unavailable estimates with large negative codes, so negatives become
"no data". Public domain.

Metrics:
  home_value          B25077  median home value (criterion 9)
  property_tax_pct    B25103 / B25077  median real-estate tax / median home value, % per year
  median_age          B01002  median age
  median_income       B19013  median household income
  pct_bachelors       B15003  % of adults 25+ with a bachelor's degree or higher
  pct_with_children   B11005  % of households with anyone under 18
  pct_white, pct_black, pct_hispanic, pct_asian, pct_native   B03002 race/ethnicity
      (shown and mapped, never scored)
  unemployment_pct    B23025  unemployed / civilian labor force, %
  median_rent         B25064  median gross rent, $ per month (rent plus utilities)
"""

import pandas as pd
from sqlalchemy import Engine

from pipeline import values as raw
from pipeline.download import RAW_DIR, fetch

URL = "https://www2.census.gov/programs-surveys/acs/summary_file/2024/table-based-SF/data/5YRData/acsdt5y2024-{t}.dat"
TABLES = ["b25077", "b25103", "b01002", "b19013", "b15003", "b11005", "b03002", "b23025", "b25064"]


def path(table: str):
    return RAW_DIR / "acs" / f"acsdt5y2024-{table}.dat"


def download() -> None:
    """Fetch each table file (15-90 MB each, skipped if cached)."""
    for t in TABLES:
        fetch(URL.format(t=t), path(t))


def read(table: str) -> pd.DataFrame:
    """County rows of one table, numeric, indexed by 5-digit FIPS; negatives -> NaN."""
    df = pd.read_csv(path(table), sep="|", dtype=str)
    df = df[df["GEO_ID"].str.startswith("0500000US")]
    df = df.set_index(df["GEO_ID"].str[-5:]).drop(columns="GEO_ID").apply(pd.to_numeric, errors="coerce")
    return df.where(df >= 0)


def load(engine: Engine) -> None:
    """Compute every ACS metric and save to raw_values."""
    home = read("b25077")["B25077_E001"]
    raw.save(engine, "home_value", home.where(home > 0))
    tax = read("b25103")["B25103_E001"]
    raw.save(engine, "property_tax_pct", tax / home.where(home > 0) * 100)
    raw.save(engine, "median_age", read("b01002")["B01002_E001"])
    raw.save(engine, "median_income", read("b19013")["B19013_E001"])

    edu = read("b15003")   # E001 = adults 25+; E022-E025 = bachelor's, master's, professional, doctorate
    raw.save(engine, "pct_bachelors",
             edu[[f"B15003_E0{n}" for n in (22, 23, 24, 25)]].sum(axis=1) / edu["B15003_E001"] * 100)
    hh = read("b11005")    # E001 = households; E002 = households with one or more people under 18
    raw.save(engine, "pct_with_children", hh["B11005_E002"] / hh["B11005_E001"] * 100)

    jobs = read("b23025")  # E003 civilian labor force; E005 unemployed
    raw.save(engine, "unemployment_pct", jobs["B23025_E005"] / jobs["B23025_E003"].where(jobs["B23025_E003"] > 0) * 100)
    rent = read("b25064")["B25064_E001"]
    raw.save(engine, "median_rent", rent.where(rent > 0))

    race = read("b03002")  # E001 total; E003 White NH; E004 Black NH; E005 AIAN NH; E006 Asian NH; E012 Hispanic
    total = race["B03002_E001"]
    for metric, col in [("pct_white", "E003"), ("pct_black", "E004"), ("pct_native", "E005"),
                        ("pct_asian", "E006"), ("pct_hispanic", "E012")]:
        raw.save(engine, metric, race[f"B03002_{col}"] / total * 100)
