"""Terrain (criterion 5) from USGS 3DEP elevation.

For each county we ask the 3DEP ImageServer for an elevation grid covering the
county's bounding box, already projected to EPSG:5070 (meters, equal-area) at
60 m cells. Each response is cached as data/raw/3dep/<geoid>.tif. Then, using
only cells inside the county:

- pct_gentle_slope: % of cells with slope under 15% (rise/run), i.e. land you
  can plow, graze, or build on without terracing.
- relief_m: elevation range between the 10th and 90th percentile cells. P10-P90
  ignores a single peak or gorge and describes the county's typical "hilliness".

Slope is computed from the grid with np.gradient: the change in elevation per
meter in x and in y; slope = sqrt(dz/dx^2 + dz/dy^2). At 60 m cells, slopes are
a little gentler than at the native 10-30 m, which is fine for comparing
counties. Public domain (USGS).
"""

import logging
import math
import time
from concurrent.futures import ThreadPoolExecutor

import numpy as np
import pandas as pd
import rasterio
import rasterio.transform
import requests
from rasterio.features import geometry_mask
from sqlalchemy import Engine

from pipeline import values as raw
from pipeline.download import RAW_DIR
from pipeline.zonal import counties_for

log = logging.getLogger(__name__)

URL = "https://elevation.nationalmap.gov/arcgis/rest/services/3DEPElevation/ImageServer/exportImage"
CACHE = RAW_DIR / "3dep"
CELL_M = 60
GENTLE_SLOPE = 0.15     # 15% = 8.5 degrees
WORKERS = 4             # parallel requests; modest, to be polite to USGS
TILE = 2000             # cells per side per request; the server fails on much larger


def _request_tile(geoid: str, minx: float, miny: float, width: int, height: int) -> bytes:
    """One exportImage request for a width x height block of 60 m cells."""
    params = {
        "bbox": f"{minx},{miny},{minx + width * CELL_M},{miny + height * CELL_M}",
        "bboxSR": 5070, "imageSR": 5070, "size": f"{width},{height}",
        "format": "tiff", "pixelType": "F32", "compression": "LZ77",
        "interpolation": "RSP_BilinearInterpolation", "f": "image",
    }
    for attempt in range(4):
        try:
            resp = requests.get(URL, params=params, timeout=300)
            resp.raise_for_status()
            if not resp.content.startswith((b"II*", b"MM")):  # TIFF magic bytes
                raise RuntimeError(f"not a TIFF: {resp.content[:200]!r}")
            return resp.content
        except Exception as exc:  # network hiccups: back off and retry
            if attempt == 3:
                raise
            log.warning("  %s: %s; retrying", geoid, str(exc)[:120])
            time.sleep(5 * (attempt + 1))
    raise AssertionError("unreachable")


def fetch_county(geoid: str, bounds: tuple[float, float, float, float]) -> str:
    """Download one county's elevation grid (EPSG:5070, 60 m) unless cached.

    The server fails on very large images (Aroostook County, ME is about
    3,200 x 3,200 cells), so big counties are requested as tiles of at most
    TILE x TILE cells and stitched back together. Tiles share the same 60 m
    grid, so stitching is just placing arrays side by side.
    """
    path = CACHE / f"{geoid}.tif"
    if path.exists():
        return str(path)
    minx, miny, maxx, maxy = bounds
    # Snap the box to whole 60 m cells, so every cell is exactly 60 m square.
    minx, miny = math.floor(minx / CELL_M) * CELL_M, math.floor(miny / CELL_M) * CELL_M
    width = math.ceil((maxx - minx) / CELL_M)
    height = math.ceil((maxy - miny) / CELL_M)
    top = miny + height * CELL_M
    mosaic = np.full((height, width), np.nan, dtype=np.float32)
    for row0 in range(0, height, TILE):
        for col0 in range(0, width, TILE):
            h, w = min(TILE, height - row0), min(TILE, width - col0)
            tile_miny = top - (row0 + h) * CELL_M
            data = _request_tile(geoid, minx + col0 * CELL_M, tile_miny, w, h)
            with rasterio.MemoryFile(data) as mem, mem.open() as src:
                mosaic[row0:row0 + h, col0:col0 + w] = src.read(1)
    CACHE.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".part")
    profile = {"driver": "GTiff", "height": height, "width": width, "count": 1, "dtype": "float32",
               "crs": "EPSG:5070", "transform": rasterio.transform.from_origin(minx, top, CELL_M, CELL_M),
               "compress": "deflate", "nodata": np.nan}
    with rasterio.open(tmp, "w", **profile) as dst:
        dst.write(mosaic, 1)
    tmp.rename(path)
    return str(path)


def county_terrain(path: str, geom) -> tuple[float | None, float | None]:
    """% gentle slope and P10-P90 relief for the cells inside one county."""
    with rasterio.open(path) as src:
        elev = src.read(1).astype(np.float64)
        inside = geometry_mask([geom], out_shape=elev.shape, transform=src.transform, invert=True)
    # 3DEP returns huge negative values (or NaN) where there is no land data.
    valid = inside & np.isfinite(elev) & (elev > -500)
    if valid.sum() < 10:
        return None, None
    elev_filled = np.where(np.isfinite(elev) & (elev > -500), elev, np.nan)
    dz_dy, dz_dx = np.gradient(elev_filled, CELL_M)
    slope = np.sqrt(dz_dx ** 2 + dz_dy ** 2)
    ok_slope = valid & np.isfinite(slope)
    pct_gentle = float((slope[ok_slope] < GENTLE_SLOPE).mean() * 100) if ok_slope.any() else None
    p10, p90 = np.percentile(elev[valid], [10, 90])
    return pct_gentle, float(p90 - p10)


def load(engine: Engine, states: list[str]) -> None:
    """Fetch (cached) and summarize every county in the requested states."""
    counties = counties_for(engine, states).to_crs(5070)
    todo = [(r.geoid, r.geom) for r in counties.itertuples()]
    log.info("Terrain for %d counties (%d cached)", len(todo),
             sum((CACHE / f"{g}.tif").exists() for g, _ in todo))
    start = time.perf_counter()
    paths = {}
    with ThreadPoolExecutor(WORKERS) as pool:
        futures = {g: pool.submit(fetch_county, g, geom.bounds) for g, geom in todo}
        for i, (g, fut) in enumerate(futures.items(), 1):
            paths[g] = fut.result()
            if i % 25 == 0:
                log.info("  %d/%d grids ready (%.0fs)", i, len(todo), time.perf_counter() - start)
    gentle, relief = {}, {}
    for g, geom in todo:
        gentle[g], relief[g] = county_terrain(paths[g], geom)
    raw.save(engine, "pct_gentle_slope", pd.Series(gentle, dtype=float))
    raw.save(engine, "relief_m", pd.Series(relief, dtype=float))
