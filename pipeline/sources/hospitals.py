"""Drive time to the nearest hospital with emergency care.

Healthcare access had only doctors per 100,000 residents (County Health Rankings), which says
nothing about how far a county is from a hospital. This adds typical drive minutes from each
county's population center to the nearest open general acute care or critical access hospital
(the ones with emergency departments), on OpenStreetMap roads, no traffic.

Hospitals: FEMA's public "Hospitals RAPT" layer (Resilience Analysis and Planning Tool), built
from DHS HIFLD hospital data (HIFLD's own open portal was retired). U.S. government data.
https://services.arcgis.com/XG15cJAlne2vxtgt/arcgis/rest/services/Hospitals_RAPT/FeatureServer/6

Routing reuses drivetime.py: the same ORS client (daily budget, throttling), road snapping, and
batching. Each county is routed to its 5 straight-line-nearest hospitals; results are cached in
data/raw/ors/hospital_results.jsonl, so reruns send nothing.
"""

import json
import logging

import pandas as pd
import requests
from sqlalchemy import Engine, text

from pipeline import values as raw
from pipeline.download import RAW_DIR
from pipeline.sources import drivetime as dt

log = logging.getLogger(__name__)

LAYER = "https://services.arcgis.com/XG15cJAlne2vxtgt/arcgis/rest/services/Hospitals_RAPT/FeatureServer/6/query"
PATH = RAW_DIR / "hospitals" / "hospitals_rapt.json"
RESULTS = dt.CACHE / "hospital_results.jsonl"
TYPES = ("GENERAL ACUTE CARE", "CRITICAL ACCESS")
PER_COUNTY = 5
DETOUR, KMH = 1.3, 60        # straight-line fallback for pairs ORS can't route: 1.3x detour at 60 km/h
BATCH = 50


def download() -> None:
    """Open general acute care and critical access hospitals (about 5,500 points), cached as JSON."""
    if PATH.exists():
        return
    rows, offset = [], 0
    where = "STATUS = 'OPEN' AND TYPE IN ('" + "', '".join(TYPES) + "')"
    while True:
        resp = requests.get(LAYER, timeout=120, params={
            "where": where, "outFields": "ID,NAME,CITY,STATE,TYPE,BEDS,LATITUDE,LONGITUDE,VAL_DATE",
            "returnGeometry": "false", "f": "json", "orderByFields": "FID", "resultOffset": offset, "resultRecordCount": 2000})
        resp.raise_for_status()
        page = [f["attributes"] for f in resp.json().get("features", [])]
        rows += page
        if len(page) < 2000:
            break
        offset += 2000
    PATH.parent.mkdir(parents=True, exist_ok=True)
    PATH.write_text(json.dumps(rows))
    log.info("Saved %s (%d hospitals)", PATH, len(rows))


def load(engine: Engine) -> None:
    """Route counties to nearby hospitals (cached, quota-aware) and save drive_min_hospital."""
    hosp = pd.DataFrame(json.loads(PATH.read_text()))
    hosp = hosp[hosp.LATITUDE.between(24, 50) & hosp.LONGITUDE.between(-125, -66)].copy()
    hosp["hid"] = hosp["ID"].astype(str)
    with engine.begin() as conn:
        conn.execute(text("DROP TABLE IF EXISTS hospital_points"))
        conn.execute(text("CREATE TABLE hospital_points (hid text PRIMARY KEY, name text, type text, pt geometry(Point, 4326))"))
        conn.execute(text("INSERT INTO hospital_points VALUES (:hid, :name, :type, ST_SetSRID(ST_MakePoint(:lon, :lat), 4326)) "
                          "ON CONFLICT DO NOTHING"),
                     [{"hid": r.hid, "name": r.NAME, "type": r.TYPE, "lon": r.LONGITUDE, "lat": r.LATITUDE} for r in hosp.itertuples()])
        conn.execute(text("CREATE INDEX ON hospital_points USING gist (pt)"))
        origins = {g: (x, y) for g, x, y in conn.execute(text("""
            SELECT c.geoid, ST_X(o.pt), ST_Y(o.pt) FROM counties c LEFT JOIN county_popcenters pc USING (geoid)
            CROSS JOIN LATERAL (SELECT COALESCE(pc.geom, ST_PointOnSurface(c.geom)) AS pt) o"""))}
        cands = {}
        for g, hid in conn.execute(text("""
            SELECT c.geoid, h.hid FROM counties c LEFT JOIN county_popcenters pc USING (geoid)
            CROSS JOIN LATERAL (SELECT hid FROM hospital_points
                                ORDER BY pt <-> COALESCE(pc.geom, ST_PointOnSurface(c.geom)) LIMIT :k) h"""), {"k": PER_COUNTY}):
            cands.setdefault(g, set()).add(hid)
        points = {h: (x, y) for h, x, y in conn.execute(text("SELECT hid, ST_X(pt), ST_Y(pt) FROM hospital_points"))}
    log.info("Hospitals: %d in the lower 48; %d counties to route to their %d nearest", len(points), len(origins), PER_COUNTY)

    done, retried = dt.load_results(RESULTS)
    _, town_retried = dt.load_results()          # counties whose snapped start point failed for towns
    todo = sorted(g for g in origins if g not in done)
    # Pairs ORS couldn't route (a point snapped onto a road piece cut off from the rest, e.g. on
    # Nantucket): retry once from the unsnapped county and hospital points.
    stuck = {g: {h for h, v in done[g].items() if v is None} for g in done
             if g not in retried and any(v is None for v in done[g].values())}
    if todo or stuck:
        client = dt.OrsClient()
        try:
            snapped_h = dt.snap(client, "hospitals", {h: points[h] for h in sorted({h for g in todo for h in cands[g]})}) if todo else {}
            snapped_o = dt.snap(client, "origins", {g: origins[g] for g in todo}) if todo else {}
            starts = {g: list(origins[g]) if g in town_retried else snapped_o[g] for g in todo}
            if todo:
                dt.route_batches(client, todo, starts, snapped_h, cands, done, batch_size=BATCH, results=RESULTS)
            if stuck:
                log.info("Retrying %d counties' unroutable hospital pairs from unsnapped points", len(stuck))
                dt.route_batches(client, sorted(stuck), {g: list(origins[g]) for g in stuck},
                                 {h: list(points[h]) for hs in stuck.values() for h in hs}, stuck, done,
                                 retry=True, batch_size=BATCH, merge=True, results=RESULTS)
        except dt.QuotaReached as exc:
            log.warning("Stopping cleanly: %s. Rerun tomorrow to finish hospital routing.", exc)
        finally:
            log.info("ORS requests this run (hospitals): %d matrix, %d snap (today total: %d matrix)",
                     client.used["matrix"], client.used["snap"], client.usage[client.today]["matrix"])
    # Pairs ORS still can't route (gaps in its road graph: Nantucket's own hospital 1.3 km away,
    # the Florida Keys) get a straight-line estimate; a county takes its fastest pair either way.
    with engine.connect() as conn:
        km = {(g, h): d / 1000 for g, h, d in conn.execute(text("""
            SELECT c.geoid, h.hid, ST_Distance(COALESCE(pc.geom, ST_PointOnSurface(c.geom))::geography, h.pt::geography)
            FROM counties c LEFT JOIN county_popcenters pc USING (geoid)
            JOIN hospital_points h ON h.hid = ANY(:hids)
            WHERE c.geoid = ANY(:gs)"""), {"hids": sorted({h for secs in done.values() for h, v in secs.items() if v is None}),
                                           "gs": sorted(g for g, secs in done.items() if any(v is None for v in secs.values()))})}
    minutes, estimated = {}, 0
    for g, secs in done.items():
        routed = [v / 60 for v in secs.values() if v is not None]
        guess = [km[(g, h)] * DETOUR / KMH * 60 for h, v in secs.items() if v is None and (g, h) in km]
        if routed or guess:
            minutes[g] = min(routed + guess)
            estimated += bool(guess) and (not routed or min(guess) < min(routed))
    log.info("Hospital drive times for %d counties (%d from a straight-line estimate)", len(minutes), estimated)
    raw.save(engine, "drive_min_hospital", pd.Series(minutes, dtype=float))
