"""Water & landscape: ocean coast, Great Lakes shore, large lakes, major rivers.

Sources (all free):
- Census TIGER coastline (2025). Lines tagged Atlantic / Pacific / Gulf / Great
  Lakes / Arctic / Caribbean. Public domain.
- Natural Earth 1:10m lakes (plus the more detailed North America lakes
  supplement) and rivers. Natural Earth only draws water that is big enough to show on a
  national map, which is exactly the meaning of "a large lake" or "a major
  river" here. Public domain.

- HydroLAKES v1.0 (Messager et al. 2016, HydroSHEDS), every lake and reservoir of
  10 ha or more, CC-BY 4.0. Natural Earth has only about 500 lakes in the
  lower 48 and misses many large reservoirs, so the "large lake" test (5+ sq km
  inside the county) now uses HydroLAKES; Natural Earth still supplies names where
  HydroLAKES has none, and the Great Lakes. Rivers stay Natural Earth: its major
  rivers match the meaning of "a major river" and carry names.

Share of the county that is water comes from the Census AWATER field we
already load with the county shapes (see sql/water.sql).
"""

import logging

import geopandas as gpd
import pandas as pd
from sqlalchemy import Engine, text

from pipeline.download import RAW_DIR, fetch
from pipeline.sql import run_sql_file

log = logging.getLogger(__name__)

DIR = RAW_DIR / "water"
COAST_URL = "https://www2.census.gov/geo/tiger/TIGER2025/COASTLINE/tl_2025_us_coastline.zip"
NE = "https://naciscdn.org/naturalearth/10m/physical/{}.zip"
LAKES = ("ne_10m_lakes", "ne_10m_lakes_north_america")
# Rivers: only the global layer. Its scalerank 1-7 rivers (Mississippi ... Susquehanna, Connecticut)
# touch about 30% of counties; adding the North America supplement would flag 80% (every big creek).
RIVERS = ("ne_10m_rivers_lake_centerlines",)
CONUS_BBOX = (-125.5, 24.0, -66.5, 49.6)
HYDROLAKES_URL = "https://data.hydrosheds.org/file/hydrolakes/HydroLAKES_polys_v10_shp.zip"
HYDROLAKES_ZIP = DIR / "HydroLAKES_polys_v10_shp.zip"
GREAT_LAKES = ("Superior", "Michigan", "Huron", "Erie", "Ontario")


def download() -> None:
    """Coastline plus the four Natural Earth files (skipped if cached)."""
    fetch(COAST_URL, DIR / "tl_2025_us_coastline.zip")
    for name in LAKES + RIVERS:
        fetch(NE.format(name), DIR / f"{name}.zip")
    fetch(HYDROLAKES_URL, HYDROLAKES_ZIP)   # 820 MB, global


def _hydrolakes() -> gpd.GeoDataFrame:
    """Lower-48 HydroLAKES lakes of 1 sq km or more (the rule is 5 sq km inside a county; margin for the union)."""
    gdf = gpd.read_file(f"zip://{HYDROLAKES_ZIP}!HydroLAKES_polys_v10_shp/HydroLAKES_polys_v10.shp",
                        bbox=CONUS_BBOX, where="Lake_area >= 1", columns=["Hylak_id", "Lake_name", "Lake_type", "Lake_area"])
    gdf = gdf[~gdf["Lake_name"].isin(GREAT_LAKES)]
    out = gpd.GeoDataFrame({"hylak_id": gdf["Hylak_id"], "name": gdf["Lake_name"].replace("", None),
                            "reservoir": gdf["Lake_type"] == 2, "area_km2": gdf["Lake_area"]},
                           geometry=gdf.geometry, crs=4326).rename_geometry("geom")
    log.info("HydroLAKES: %d lakes of 1+ sq km in the lower-48 box", len(out))
    return out


def _read(names: tuple[str, ...], kind: str) -> gpd.GeoDataFrame:
    """Read Natural Earth layers, keep the lower 48, and keep just name + shape."""
    frames = []
    for name in names:
        gdf = gpd.read_file(f"zip://{DIR / name}.zip", bbox=CONUS_BBOX).to_crs(4326)
        # Lake features include man-made reservoirs; both count as "a lake" to a home buyer.
        label = gdf["name"] if "name" in gdf else pd.Series([None] * len(gdf), index=gdf.index)
        frames.append(gpd.GeoDataFrame({"name": label, "featurecla": gdf["featurecla"], "scalerank": gdf["scalerank"],
                                        "src": name}, geometry=gdf.geometry, crs=4326))
    out = pd.concat(frames, ignore_index=True)
    out = out[out.geometry.notna() & ~out.geometry.is_empty]
    log.info("Natural Earth %s: %d features in the lower 48", kind, len(out))
    return gpd.GeoDataFrame(out, geometry="geometry", crs=4326).rename_geometry("geom")


def load(engine: Engine) -> None:
    """Load the line/polygon layers, then intersect them with counties in SQL."""
    coast = gpd.read_file(f"zip://{DIR / 'tl_2025_us_coastline.zip'}").to_crs(4326)
    coast = coast.rename(columns={"NAME": "name"})[["name", "geometry"]].rename_geometry("geom")
    with engine.begin() as conn:
        conn.execute(text("DROP TABLE IF EXISTS water_coast, water_lakes, water_hydrolakes, water_rivers CASCADE"))
    coast.to_postgis("water_coast", engine, index=False)
    _read(LAKES, "lakes").to_postgis("water_lakes", engine, index=False)
    _hydrolakes().to_postgis("water_hydrolakes", engine, index=False)
    _read(RIVERS, "rivers").to_postgis("water_rivers", engine, index=False)
    log.info("Coastline: %d segments (%s)", len(coast), ", ".join(sorted(coast["name"].dropna().unique())))
    run_sql_file(engine, "water.sql")
