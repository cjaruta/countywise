"""Zonal statistics: turn a raster (grid of values) into one number per county.

We use exactextract, which weights every raster cell by the fraction of it that
falls inside the county polygon. That matters for small counties covered by
only a few dozen 4 km cells. Results go into `raw_values` via pipeline/values.py.

Where people live: a county's whole-area average includes mountaintops and empty desert
(Sevier TN's Smokies, Kern CA's Mojave). `people_means` instead reads the raster at the Census
2020 block group centers of population (about 240,000 points) and averages them weighted by
each block group's population. Climate and air use that; the whole-area value is kept as
`<metric>_area` for reference.
"""

import logging

import geopandas as gpd
import numpy as np
import pandas as pd
import rasterio
from exactextract import exact_extract
from sqlalchemy import Engine, text

from pipeline import values as raw
from pipeline.download import RAW_DIR, fetch
from pipeline.states import CONUS_STATES

PEOPLE_URL = "https://www2.census.gov/geo/docs/reference/cenpop2020/blkgrp/CenPop2020_Mean_BG.txt"
PEOPLE_PATH = RAW_DIR / "census" / "CenPop2020_Mean_BG.txt"
_people: pd.DataFrame | None = None     # block group points with their county, loaded once per run

log = logging.getLogger(__name__)


def counties_for(engine: Engine, states: list[str]) -> gpd.GeoDataFrame:
    """Load the requested states' county polygons from PostGIS."""
    fips = [CONUS_STATES[s] for s in states]
    return gpd.read_postgis(
        "SELECT geoid, geom FROM counties WHERE statefp = ANY(%(f)s) ORDER BY geoid",
        engine, geom_col="geom", params={"f": fips})


def county_means(raster: str, counties: gpd.GeoDataFrame) -> pd.Series:
    """Coverage-weighted mean of the raster for each county, indexed by geoid.

    Counties are reprojected to the raster's CRS first, because exactextract
    compares polygons and cells in the raster's coordinates.
    """
    with rasterio.open(raster) as src:
        crs = src.crs
    polys = counties.to_crs(crs)
    df = exact_extract(raster, polys, "mean", include_cols=["geoid"], output="pandas")
    return df.set_index("geoid")["mean"]


def download_people() -> None:
    """Census 2020 block group centers of population (about 10 MB, public domain)."""
    fetch(PEOPLE_URL, PEOPLE_PATH)


def people_points(engine: Engine) -> pd.DataFrame:
    """Block group population centers (lon, lat, pop) with the county they fall in.

    Counties are assigned by location, not by the block group code, because 2020 Connecticut
    codes still use the old counties while our counties are the 2022 planning regions.
    """
    global _people
    if _people is not None:
        return _people
    df = pd.read_csv(PEOPLE_PATH, encoding="utf-8-sig", dtype=str)
    df = pd.DataFrame({"lon": df.LONGITUDE.astype(float), "lat": df.LATITUDE.astype(float),
                       "pop": df.POPULATION.astype(float)})
    df = df[df["pop"] > 0].reset_index(drop=True)
    with engine.begin() as conn:
        conn.execute(text("DROP TABLE IF EXISTS people_points"))
        conn.execute(text("CREATE TEMP TABLE people_points (i int, pt geometry(Point, 4326))"))
        conn.execute(text("INSERT INTO people_points SELECT i, ST_SetSRID(ST_MakePoint(x, y), 4326) "
                          "FROM unnest(CAST(:i AS int[]), CAST(:x AS float8[]), CAST(:y AS float8[])) AS t(i, x, y)"),
                     {"i": list(range(len(df))), "x": df.lon.tolist(), "y": df.lat.tolist()})
        rows = conn.execute(text("""SELECT p.i, c.geoid FROM people_points p
            JOIN counties c ON ST_Intersects(c.geom, p.pt)""")).all()
    county = dict(rows)
    df["geoid"] = [county.get(i) for i in range(len(df))]
    _people = df.dropna(subset=["geoid"])
    log.info("People points: %d block groups in %d counties (%d people)",
             len(_people), _people.geoid.nunique(), _people["pop"].sum())
    return _people


def people_means(raster: str, engine: Engine, geoids: set[str]) -> pd.Series:
    """Population-weighted mean of the raster at block group centers, per county.

    Points that fall on nodata (a center on a lake or just off the coast) are skipped; a county
    with no valid point gets no value here and keeps its whole-area mean.
    """
    pts = people_points(engine)
    pts = pts[pts.geoid.isin(geoids)]
    with rasterio.open(raster) as src:
        vals = np.array([v[0] for v in src.sample(zip(pts.lon, pts.lat))], dtype="float64")
        nodata = src.nodata
    ok = np.isfinite(vals) & (vals > -9000)
    if nodata is not None and np.isfinite(nodata):
        ok &= vals != nodata
    d = pts.assign(v=vals)[ok]
    d = d.assign(w=d["pop"] * d["v"])
    g = d.groupby("geoid")[["w", "pop"]].sum()
    return g["w"] / g["pop"]


def both_means(engine: Engine, states: list[str], raster: str) -> tuple[pd.Series, pd.Series]:
    """(where people live, whole county) means; the first falls back to the second where empty."""
    counties = counties_for(engine, states)
    area = county_means(raster, counties)
    people = people_means(raster, engine, set(counties.geoid)).reindex(area.index)
    filled = people.isna() & area.notna()
    if filled.any():
        log.info("  %d counties with no valid population point keep the whole-area mean", filled.sum())
    return people.fillna(area), area


def extract(engine: Engine, states: list[str], raster: str, metric: str, scale: float = 1.0,
            by_people: bool = False, keep_area: bool = False) -> pd.Series:
    """Average `raster` over each county, multiply by `scale` (unit conversion), and save.

    by_people: weight by where people live; keep_area also saves the whole-area mean as
    `<metric>_area`.
    """
    log.info("Zonal mean of %s -> %s%s", raster, metric, " (where people live)" if by_people else "")
    if not by_people:
        values = county_means(raster, counties_for(engine, states)) * scale
        raw.save(engine, metric, values)
        return values
    people, area = both_means(engine, states, raster)
    raw.save(engine, metric, people * scale)
    if keep_area:
        raw.save(engine, f"{metric}_area", area * scale)
    return people * scale
