"""Public land share per county from PAD-US 4.1.

Source: USGS Gap Analysis Project, Protected Areas Database of the United States
(PAD-US) 4.1, Fee layer (who owns the land), https://doi.org/10.5066/P96WBCHS.
Public domain. USGS's own download site (ScienceBase) blocks scripted downloads,
so we use the GeoParquet copy on source.coop (Carl Boettiger, UC Berkeley) and
check it against published federal land shares by state (pipeline/check.py).

How a share is computed, and why this way:
1. Read the Fee layer in chunks (about 1 GB; never all in memory at once) and keep
   lower-48 features.
2. "Burn" the polygons onto three yes/no grids of 150 m cells in an equal-area
   projection (EPSG:5070): government-owned land, government land open to the
   public, and federal land. A cell covered by two overlapping parcels is still
   just "yes", so overlaps are never counted twice (summing polygon areas would).
3. The mean of a yes/no grid over a county is the share of the county that is
   "yes" (exactextract, same as the climate rasters).

Metrics: pct_public_land (federal, state, local, district or joint ownership),
pct_public_open (the part of that with open public access), pct_federal_land.
Tribal and private conservation land are not counted as public.
"""

import json
import logging

import geopandas as gpd
import numpy as np
import pyarrow.parquet as pq
import rasterio
from rasterio.features import rasterize
from rasterio.transform import from_origin
from sqlalchemy import Engine

from pipeline import values as raw
from pipeline import zonal
from pipeline.download import RAW_DIR, fetch
from pipeline.states import CONUS_STATES

log = logging.getLogger(__name__)

PROCESSED_DIR = RAW_DIR.parent / "processed"   # data/processed: rebuilt from the cached download
URL = "https://data.source.coop/cboettig/padus/padus-4-1/fee.parquet"
PARQUET = RAW_DIR / "padus" / "padus41_fee.parquet"
GRIDS = {m: PROCESSED_DIR / f"padus_{m}.tif" for m in ("pct_public_land", "pct_public_open", "pct_federal_land")}

PUBLIC_OWNERS = {"FED", "STAT", "LOC", "DIST", "JNT"}
CELL_M = 150
# Lower-48 extent in EPSG:5070 (CONUS Albers), with a margin.
WEST, EAST, SOUTH, NORTH = -2_400_000, 2_300_000, 230_000, 3_200_000


def download() -> None:
    """Fetch the PAD-US 4.1 Fee GeoParquet (about 1 GB; skipped if cached)."""
    fetch(URL, PARQUET)


def _geometry_column(pf: pq.ParquetFile) -> str:
    """GeoParquet names its geometry column in the file metadata ("geo")."""
    meta = pf.schema_arrow.metadata or {}
    if b"geo" in meta:
        return json.loads(meta[b"geo"])["primary_column"]
    return "SHAPE"


def build_grids() -> None:
    """Burn government, open-access and federal land onto 150 m yes/no grids (cached)."""
    if all(p.exists() for p in GRIDS.values()):
        log.info("PAD-US grids cached: %s", ", ".join(p.name for p in GRIDS.values()))
        return
    width, height = (EAST - WEST) // CELL_M, (NORTH - SOUTH) // CELL_M
    transform = from_origin(WEST, NORTH, CELL_M, CELL_M)
    grids = {m: np.zeros((height, width), dtype=np.uint8) for m in GRIDS}
    pf = pq.ParquetFile(PARQUET)
    geom_col = _geometry_column(pf)
    cols = [geom_col, "State_Nm", "Own_Type", "Pub_Access"]
    states = set(CONUS_STATES)
    kept = 0
    for i, batch in enumerate(pf.iter_batches(columns=cols, batch_size=20_000)):
        df = batch.to_pandas()
        df = df[df["State_Nm"].isin(states) & df["Own_Type"].isin(PUBLIC_OWNERS) & df[geom_col].notna()]
        if df.empty:
            continue
        geoms = gpd.GeoSeries.from_wkb(df[geom_col], crs=4326).to_crs(5070)
        geoms = geoms[~geoms.is_empty]
        df = df.loc[geoms.index]
        masks = {"pct_public_land": np.ones(len(df), bool),
                 "pct_public_open": (df["Pub_Access"] == "OA").to_numpy(),
                 "pct_federal_land": (df["Own_Type"] == "FED").to_numpy()}
        for metric, mask in masks.items():
            shapes = [(g, 1) for g in geoms[mask]]
            if shapes:
                rasterize(shapes, out=grids[metric], transform=transform, merge_alg=rasterio.enums.MergeAlg.replace)
        kept += len(df)
        log.info("  PAD-US batch %d: %d public parcels burned so far", i + 1, kept)
    PROCESSED_DIR.mkdir(parents=True, exist_ok=True)
    profile = {"driver": "GTiff", "width": width, "height": height, "count": 1, "dtype": "uint8",
               "crs": "EPSG:5070", "transform": transform, "compress": "deflate", "tiled": True}
    for metric, arr in grids.items():
        with rasterio.open(GRIDS[metric], "w", **profile) as dst:   # no nodata: 0 means "not this kind of land"
            dst.write(arr, 1)
        log.info("Wrote %s (%.1f%% of the grid is yes)", GRIDS[metric].name, 100 * arr.mean())


def load(engine: Engine, states: list[str]) -> None:
    """Share of each county (0-100%) that is public, open-access public, and federal land."""
    build_grids()
    counties = zonal.counties_for(engine, states)
    for metric, path in GRIDS.items():
        log.info("Zonal mean of %s -> %s", path.name, metric)
        raw.save(engine, metric, zonal.county_means(str(path), counties) * 100)
