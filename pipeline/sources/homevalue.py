"""Current home values: Zillow ZHVI, with ACS x FHFA growth where Zillow has no county.

ACS median home value (acs.py) is owner-reported and averages 2020-2024, so in fast-moving
markets it lags today's prices by years. Two newer sources fix that:

1. Zillow Home Value Index (ZHVI), county level, all homes (single-family + condo), middle
   tier, smoothed, seasonally adjusted: Zillow's estimate of a typical home's value, monthly.
   Zillow's research data is free for public use with clear attribution to Zillow
   (zillow.com/research/data). zillow.com refuses scripted downloads, so Caden downloads the
   county CSV by hand into data/raw/zillow/ (any file named County_zhvi*.csv); we never fetch it.
2. FHFA House Price Index for counties (all-transactions, annual, public domain): a repeat-sales
   and appraisal index from Fannie Mae / Freddie Mac mortgages. It gives price growth, not
   prices, so for counties Zillow doesn't cover: value = ACS median x HPI(latest year) /
   mean HPI(2020-2024), the ACS window. Counties without their own FHFA index use the median
   growth of their state's counties.

Connecticut: Zillow still uses the 8 pre-2022 counties, and an old county can mix very
different towns (Fairfield County holds both Greenwich and Bridgeport), so copying its value
would mislabel regions. Instead each planning region keeps its own ACS median and takes the
area-weighted Zillow price growth of the old counties it overlaps (latest month / mean of
2020-2024), the same idea as the FHFA fallback.

Result: home_value_now (dollars) and home_value_src (1 = Zillow, 2 = ACS x county FHFA,
3 = ACS x state median FHFA growth, 4 = ACS x Zillow growth for Connecticut regions).
"""

import logging

import pandas as pd
from sqlalchemy import Engine, text

from pipeline import values as raw
from pipeline.download import RAW_DIR, fetch

log = logging.getLogger(__name__)

FHFA_URL = "https://www.fhfa.gov/hpi/download/annual/hpi_at_county.xlsx"
FHFA_PATH = RAW_DIR / "fhfa" / "hpi_at_county.xlsx"
ZILLOW_DIR = RAW_DIR / "zillow"
ACS_YEARS = range(2020, 2025)
SRC_ZILLOW, SRC_FHFA, SRC_FHFA_STATE, SRC_ZILLOW_GROWTH = 1, 2, 3, 4


def download() -> None:
    """Fetch the FHFA county HPI (5 MB, skipped if cached). The Zillow file is added by hand."""
    fetch(FHFA_URL, FHFA_PATH)


def fhfa_growth() -> tuple[pd.Series, int]:
    """Per county FIPS: HPI in the latest year / mean HPI over the ACS years. And that latest year."""
    df = pd.read_excel(FHFA_PATH, skiprows=5, dtype=str)   # 5 rows of notes above the header
    df.columns = [str(c).strip() for c in df.columns]
    df = df.rename(columns={"FIPS code": "fips", "Year": "year", "HPI": "hpi"})
    df["year"] = pd.to_numeric(df["year"], errors="coerce")
    df["hpi"] = pd.to_numeric(df["hpi"], errors="coerce")
    latest = int(df["year"].max())
    wide = df.pivot_table(index="fips", columns="year", values="hpi")
    base = wide[[y for y in ACS_YEARS if y in wide]].mean(axis=1)
    growth = (wide[latest] / base).dropna()
    return growth, latest


def zillow_values() -> tuple[pd.Series, pd.Series, str | None]:
    """Latest ZHVI per county FIPS, its growth since the ACS years (latest / 2020-2024 mean), and the month."""
    files = sorted(ZILLOW_DIR.glob("County_zhvi*.csv"))
    if not files:
        log.warning("Zillow: no data/raw/zillow/County_zhvi*.csv yet; using ACS x FHFA growth for every county")
        return pd.Series(dtype=float), pd.Series(dtype=float), None
    df = pd.read_csv(files[-1], dtype={"StateCodeFIPS": str, "MunicipalCodeFIPS": str})
    months = [c for c in df.columns if c[:2] in ("19", "20") and c[4:5] == "-"]
    latest = months[-1]
    fips = df["StateCodeFIPS"].str.zfill(2) + df["MunicipalCodeFIPS"].str.zfill(3)
    vals = pd.Series(df[latest].to_numpy(), index=fips).dropna()
    acs_months = [c for c in months if int(c[:4]) in ACS_YEARS]
    growth = pd.Series((df[latest] / df[acs_months].mean(axis=1)).to_numpy(), index=fips).dropna()
    log.info("Zillow ZHVI %s: %d counties (file %s)", latest, len(vals), files[-1].name)
    return vals, growth, latest


def connecticut_growth(engine: Engine, old_values: pd.Series) -> pd.Series:
    """Zillow price growth of the old Connecticut counties -> planning regions, by area overlap."""
    old = old_values[old_values.index.str.startswith("09")]
    if old.empty:
        return pd.Series(dtype=float)
    with engine.connect() as conn:
        if not conn.execute(text("SELECT to_regclass('ct_old_counties')")).scalar():
            return pd.Series(dtype=float)
        shares = pd.DataFrame(conn.execute(text("""
            SELECT r.geoid AS region, o.geoid AS old,
                   ST_Area(ST_Transform(ST_Intersection(r.geom, o.geom), 5070)) AS a
            FROM counties r JOIN ct_old_counties o ON ST_Intersects(r.geom, o.geom)
            WHERE r.statefp = '09'""")).all(), columns=["region", "old", "a"])
    shares = shares[(shares.a > 1e5) & shares.old.isin(old.index)]
    shares["v"] = shares.old.map(old)
    return shares.groupby("region").apply(lambda d: (d.v * d.a).sum() / d.a.sum(), include_groups=False)


def load(engine: Engine) -> None:
    """Save home_value_now and home_value_src for every county with an ACS or Zillow value."""
    with engine.connect() as conn:
        rows = conn.execute(text("""SELECT c.geoid, c.state_abbr, v.value FROM counties c
            LEFT JOIN raw_values v ON v.geoid = c.geoid AND v.metric = 'home_value'""")).all()
    counties = pd.DataFrame(rows, columns=["geoid", "state", "acs"]).set_index("geoid")
    growth, year = fhfa_growth()
    zillow, zgrowth, month = zillow_values()
    ct = connecticut_growth(engine, zgrowth).reindex(counties.index)
    zillow = zillow.reindex(counties.index)
    ct_fill = zillow.isna() & ct.notna() & counties["acs"].notna()
    zillow[ct_fill] = counties["acs"][ct_fill] * ct[ct_fill]   # Connecticut regions: ACS x old-county Zillow growth

    counties["fhfa"] = growth.reindex(counties.index)
    state_growth = counties.groupby("state")["fhfa"].median()
    counties["state_fhfa"] = counties["state"].map(state_growth)
    counties["zillow"] = zillow.reindex(counties.index)

    now = counties["zillow"].copy()
    src = pd.Series(SRC_ZILLOW, index=counties.index).where(now.notna())
    src[ct_fill] = SRC_ZILLOW_GROWTH
    fill = now.isna() & counties["fhfa"].notna() & counties["acs"].notna()
    now[fill], src[fill] = counties["acs"][fill] * counties["fhfa"][fill], SRC_FHFA
    fill = now.isna() & counties["state_fhfa"].notna() & counties["acs"].notna()
    now[fill], src[fill] = counties["acs"][fill] * counties["state_fhfa"][fill], SRC_FHFA_STATE

    log.info("Home value now (Zillow %s, FHFA %d): %d Zillow, %d ACS x county FHFA, %d ACS x state FHFA, %d none",
             month or "none", year, (src == SRC_ZILLOW).sum(), (src == SRC_FHFA).sum(),
             (src == SRC_FHFA_STATE).sum(), src.isna().sum())
    raw.save(engine, "home_value_now", now.dropna())
    raw.save(engine, "home_value_src", src.dropna())
