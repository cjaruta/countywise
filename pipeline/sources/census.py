"""Census cartographic boundary counties (2025 vintage, 1:500,000).

The file covers the whole U.S., so we download it once and filter to the
states requested.
"""

import logging

import geopandas as gpd
from shapely.geometry import MultiPolygon
from sqlalchemy import Engine, text

from pipeline.download import RAW_DIR, fetch
from pipeline.states import CONUS_STATES

log = logging.getLogger(__name__)

VINTAGE = 2025
URL = f"https://www2.census.gov/geo/tiger/GENZ{VINTAGE}/shp/cb_{VINTAGE}_us_county_500k.zip"
ZIP_PATH = RAW_DIR / "census" / f"cb_{VINTAGE}_us_county_500k.zip"


def download() -> None:
    """Fetch the national county boundary zip (skipped if cached)."""
    fetch(URL, ZIP_PATH)


def read_counties(states: list[str]) -> gpd.GeoDataFrame:
    """Read the shapefile straight from the zip and keep only the requested states."""
    gdf = gpd.read_file(f"zip://{ZIP_PATH}")
    fips = {CONUS_STATES[s] for s in states}
    gdf = gdf[gdf["STATEFP"].isin(fips)].copy()

    # Census ships NAD83 (EPSG:4269). We store everything in WGS84 (EPSG:4326).
    gdf = gdf.to_crs(4326)
    # Some counties are single polygons, others multi-part (islands). One type
    # for the whole column keeps the PostGIS table strict and simple.
    gdf["geometry"] = gdf.geometry.apply(_to_multi)
    out = gdf.rename(columns={
        "GEOID": "geoid", "STATEFP": "statefp", "STUSPS": "state_abbr",
        "NAME": "name", "NAMELSAD": "full_name", "ALAND": "aland_m2", "AWATER": "awater_m2",
    })[["geoid", "statefp", "state_abbr", "name", "full_name", "aland_m2", "awater_m2", "geometry"]]
    return out.rename_geometry("geom")


def _to_multi(geom):
    """Wrap a Polygon as a one-part MultiPolygon; leave MultiPolygons alone."""
    return MultiPolygon([geom]) if geom.geom_type == "Polygon" else geom


def load(engine: Engine, states: list[str]) -> int:
    """Replace the given states' rows in `counties`. Safe to re-run."""
    gdf = read_counties(states)
    fips = sorted({CONUS_STATES[s] for s in states})
    with engine.begin() as conn:
        # Delete dependent rows first, because they reference counties (foreign keys).
        for table in ("county_scores", "county_pct", "county_metrics", "county_remoteness", "county_drive", "raw_values"):
            conn.execute(text(
                f"DELETE FROM {table} WHERE geoid IN "
                "(SELECT geoid FROM counties WHERE statefp = ANY(:f))"), {"f": fips})
        conn.execute(text("DELETE FROM counties WHERE statefp = ANY(:f)"), {"f": fips})
        gdf.to_postgis("counties", conn, if_exists="append", index=False)
    log.info("Loaded %d counties for %s", len(gdf), ", ".join(states))
    return len(gdf)
