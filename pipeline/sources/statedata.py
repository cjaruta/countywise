"""State-level sources for the state card: outlines, biggest cities, 2024 vote.

- Census cartographic boundary states, 2025, 1:500,000 (same family and scale as
  the county file, so state borders line up with county edges). Public domain.
- Census city and town population estimates, vintage 2025 (sub-est2025.csv).
  Incorporated places only (SUMLEV 162). Public domain.
- MIT Election Data and Science Lab, U.S. President 1976-2024 (Harvard Dataverse
  doi:10.7910/DVN/42MVDX), state-level returns. CC0.
Taxes and party control are hand-entered facts in sql/state_facts.sql.
"""

import logging
import re

import geopandas as gpd
import pandas as pd
from shapely.geometry import MultiPolygon
from sqlalchemy import Engine, text

from pipeline.download import RAW_DIR, fetch
from pipeline.states import CONUS_STATES

log = logging.getLogger(__name__)

STATES_URL = "https://www2.census.gov/geo/tiger/GENZ2025/shp/cb_2025_us_state_500k.zip"
STATES_ZIP = RAW_DIR / "census" / "cb_2025_us_state_500k.zip"
CITIES_URL = "https://www2.census.gov/programs-surveys/popest/datasets/2020-2025/cities/totals/sub-est2025.csv"
CITIES_CSV = RAW_DIR / "census" / "sub-est2025.csv"
# Dataverse file id 13887042 = 1976-2024-president.csv (version 10 of the dataset).
VOTE_URL = "https://dataverse.harvard.edu/api/access/datafile/13887042"
VOTE_CSV = RAW_DIR / "elections" / "1976-2024-president.csv"

CITIES_PER_STATE = 5


def download() -> None:
    """Fetch the three state files (all small; skipped if cached)."""
    fetch(STATES_URL, STATES_ZIP)
    fetch(CITIES_URL, CITIES_CSV)
    fetch(VOTE_URL, VOTE_CSV)


def read_states() -> gpd.GeoDataFrame:
    """Lower-48 + DC state outlines in EPSG:4326, one MultiPolygon each."""
    gdf = gpd.read_file(f"zip://{STATES_ZIP}")
    gdf = gdf[gdf["STUSPS"].isin(CONUS_STATES)].to_crs(4326)
    gdf["geometry"] = gdf.geometry.apply(lambda g: MultiPolygon([g]) if g.geom_type == "Polygon" else g)
    out = gdf.rename(columns={"STUSPS": "state_abbr", "STATEFP": "statefp", "NAME": "name"})
    return out[["state_abbr", "statefp", "name", "geometry"]].rename_geometry("geom")


# Census place names end in a legal description; people say "Nashville", not
# "Nashville-Davidson metropolitan government (balance)".
_SUFFIX = re.compile(r"\s+(city|town|village|borough|municipality|consolidated government|"
                     r"metropolitan government|metro government|unified government|urban county|metro township|"
                     r"city and borough|corporation|plantation)\b.*$")   # lowercase only: keeps "Jersey City"


# City-county governments named after both: keep the city people know.
_ALIASES = {"Nashville-Davidson": "Nashville", "Lexington-Fayette": "Lexington", "Butte-Silver Bow": "Butte", "Boise City": "Boise"}


def clean_place(name: str) -> str:
    """Strip the legal suffix, '(balance)', and a merged county ('Augusta-Richmond County')."""
    name = _SUFFIX.sub("", name.replace(" (balance)", "")).strip()
    name = name.split("/")[0]                                  # Louisville/Jefferson County
    name = re.sub(r"-[A-Z][\w ]+ County$", "", name)            # Augusta-Richmond County, Macon-Bibb County
    return _ALIASES.get(name, name)


def read_cities() -> pd.DataFrame:
    """Top places per state by 2025 population: state_abbr, rank, name, pop."""
    abbr = {v: k for k, v in CONUS_STATES.items()}
    df = pd.read_csv(CITIES_CSV, encoding="latin-1", dtype={"STATE": str, "SUMLEV": str})
    df = df[(df["SUMLEV"] == "162") & df["STATE"].isin(abbr)].copy()
    df["state_abbr"] = df["STATE"].map(abbr)
    df["name"] = df["NAME"].map(clean_place)
    df["pop"] = df["POPESTIMATE2025"].astype(int)
    # A place split across counties appears once at SUMLEV 162, so no dedup by county is needed;
    # keep the larger of any two same-named places (e.g. a city and a same-named town).
    df = df.sort_values("pop", ascending=False).drop_duplicates(["state_abbr", "name"])
    df["rank"] = df.groupby("state_abbr").cumcount() + 1
    return df[df["rank"] <= CITIES_PER_STATE][["state_abbr", "rank", "name", "pop"]]


def read_vote() -> pd.DataFrame:
    """2024 presidential vote share by state: rep_pct, dem_pct, other_pct (of all votes cast)."""
    df = pd.read_csv(VOTE_CSV)
    df = df[(df["year"] == 2024) & df["state_po"].isin(CONUS_STATES)]
    total = df.groupby("state_po")["totalvotes"].max()
    by_party = df.groupby(["state_po", "party_simplified"])["candidatevotes"].sum().unstack(fill_value=0)
    out = pd.DataFrame({
        "rep_pct": by_party.get("REPUBLICAN", 0) / total * 100,
        "dem_pct": by_party.get("DEMOCRAT", 0) / total * 100,
    })
    out["other_pct"] = 100 - out["rep_pct"] - out["dem_pct"]
    out.index.name = "state_abbr"
    return out.round(2).reset_index()


def load(engine: Engine) -> None:
    """Replace the states, state_cities, and state_vote tables (always all 49)."""
    states, cities, vote = read_states(), read_cities(), read_vote()
    with engine.begin() as conn:
        for t in ("state_cities", "state_vote", "states"):
            conn.execute(text(f"DROP TABLE IF EXISTS {t} CASCADE"))
        states.to_postgis("states", conn, index=False)
        conn.execute(text("ALTER TABLE states ADD PRIMARY KEY (state_abbr)"))
        cities.to_sql("state_cities", conn, index=False)
        vote.to_sql("state_vote", conn, index=False)
    log.info("Loaded %d states, %d cities, vote for %d states", len(states), len(cities), len(vote))
