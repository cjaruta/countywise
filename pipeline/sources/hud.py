"""HUD Fair Market Rents, FY2026: a second, current rent source.

HUD sets a Fair Market Rent (FMR) for every metro area and nonmetro county each
year: the 40th-percentile gross rent (rent plus utilities) for a standard unit
among recent movers. We use the 2-bedroom FMR, HUD's base figure. FY2026 took
effect Oct 1, 2025. Public domain (U.S. government work).

Why it complements ACS median gross rent: ACS covers all renters over 2020-2024
(including long-time tenants on old leases); FMR reflects what a newcomer pays now.
Showing both, and blending them in the score, guards against either one's blind spot.

HUD's dataset page answers scripts with an empty bot-check page, so we read the same
data from HUD's own ArcGIS open-data service (HUD eGIS, "Fair Market Rents" layer),
paged, simplified to ~100 m, and cached as GeoJSON. Each county takes the FMR of
the area containing its 2020 population center (New England FMR areas are town-based).
"""

import json
import logging

import geopandas as gpd
import requests
from sqlalchemy import Engine

from pipeline import values as raw
from pipeline.download import RAW_DIR

log = logging.getLogger(__name__)

LAYER = "https://services.arcgis.com/VTyQ9soqVukalItT/arcgis/rest/services/Fair_Market_Rents/FeatureServer/0/query"
PATH = RAW_DIR / "hud" / "fmr_fy2026.geojson"
PAGE = 500


def download() -> None:
    """Page through the FMR layer as GeoJSON (2,622 areas), skipped if cached."""
    if PATH.exists():
        return
    feats, offset = [], 0
    while True:
        resp = requests.get(LAYER, timeout=120, params={
            "where": "1=1", "outFields": "FMR_CODE,FMR_AREANAME,FMR_2BDR", "outSR": 4326, "f": "geojson",
            "maxAllowableOffset": 0.001, "geometryPrecision": 5,
            "orderByFields": "OBJECTID", "resultOffset": offset, "resultRecordCount": PAGE})
        resp.raise_for_status()
        page = resp.json().get("features", [])
        feats += page
        log.info("  HUD FMR: %d areas so far", len(feats))
        if len(page) < PAGE:
            break
        offset += PAGE
    PATH.parent.mkdir(parents=True, exist_ok=True)
    PATH.write_text(json.dumps({"type": "FeatureCollection", "features": feats}))
    log.info("Saved %s (%d areas)", PATH, len(feats))


def load(engine: Engine) -> None:
    """2-bedroom FMR for each county, by the FMR area containing its population center."""
    fmr = gpd.read_file(PATH)[["FMR_2BDR", "geometry"]]
    fmr = fmr[fmr["FMR_2BDR"] > 0]
    pts = gpd.read_postgis("""
        SELECT c.geoid, COALESCE(pc.geom, ST_PointOnSurface(c.geom)) AS geom
        FROM counties c LEFT JOIN county_popcenters pc USING (geoid)""", engine, geom_col="geom")
    joined = gpd.sjoin(pts, fmr.to_crs(pts.crs), how="left", predicate="within")
    # A point on a border can fall in two areas; keep one.
    rent = joined.drop_duplicates("geoid").set_index("geoid")["FMR_2BDR"]
    log.info("HUD FMR: %d of %d counties matched", rent.notna().sum(), len(rent))
    raw.save(engine, "fmr_2br", rent)
