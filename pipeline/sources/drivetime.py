"""Drive time from each county to the nearest towns and cities (OpenRouteService).

Typical drive times on OpenStreetMap roads (no live traffic: rush-hour data is
not free or public). Caden's rules for the free ORS account (500 matrix
requests/day, 40/minute), all enforced here:

1. Use the Matrix V2 endpoint, not Directions.
2. Shortlist first: for each county, PostGIS picks the nearest urban areas of
   each size class by straight-line distance (5 per class; 3 per class was tried
   for the big cities and missed Nashville for East Tennessee).
3. Batch ~10 counties per matrix request, well under 3,500 source x destination pairs.
4. Throttle under 40 requests/minute.
5. Stop cleanly at the daily quota (we stop at DAILY_BUDGET, below 500, as a
   margin) and resume next run from the saved results file.
6. Log how many requests each run used (also kept per day in usage.json).

Start points (one per county) are 2020 centers of population (or a point inside
the county). Before routing, start and town points are "snapped" to the nearest
road with the Snap endpoint (up to 5,000 points per request), so no matrix
request fails because a point sits in a field or lake. Snapped points, matrix
results, and usage are cached in data/raw/ors/.
"""

import datetime as dt
import json
import logging
import os
import time

import requests
from dotenv import load_dotenv
from sqlalchemy import Engine, text

from pipeline.download import RAW_DIR

log = logging.getLogger(__name__)

BASE = "https://api.heigit.org/openrouteservice/v2"  # moved from api.openrouteservice.org (shut off Nov 2026)
CACHE = RAW_DIR / "ors"
RESULTS = CACHE / "matrix_results.jsonl"   # one line per county: {"geoid", "seconds": {uace: s|null}}
USAGE = CACHE / "usage.json"               # {"YYYY-MM-DD": {"matrix": n, "snap": n}}
# City-size classes. The big-city thresholds sit at natural gaps in the 2020
# urban-area list: 400k+ regional hubs (Boise, Spokane, Reno, Madison), "1m" = 900k+
# so Oklahoma City, Louisville, New Orleans and Buffalo (just under 1M) count as major
# metros, 2M+ big metros (Denver, Portland, St. Louis), 5M+ the nine largest.
SIZES = {"10k": 10_000, "50k": 50_000, "100k": 100_000, "250k": 250_000,
         "400k": 400_000, "1m": 900_000, "2m": 2_000_000, "5m": 5_000_000}
PER_SIZE = {}   # candidates per size class where it differs from the default of 5
BATCH = 10               # counties per matrix request (first-time routing)
EXTEND_BATCH = 50        # counties per request when only adding new destinations (nearby counties share them)
MAX_PAIRS = 3500         # ORS limit per matrix request
MIN_INTERVAL = 1.6       # seconds between requests (37.5/minute)
DAILY_BUDGET = 480       # stop before ORS's 500/day, leaving a margin
SNAP_RADIUS_M = 5000


class QuotaReached(Exception):
    """Raised when today's budget is used up or ORS says the quota is exhausted."""


class OrsClient:
    """Tiny ORS client that throttles, counts, and enforces the daily budget."""

    def __init__(self):
        load_dotenv()
        self.key = os.getenv("ORS_API_KEY")
        if not self.key:
            raise RuntimeError("ORS_API_KEY is not set in .env (see .env.example)")
        self.used = {"matrix": 0, "snap": 0}
        self.last = 0.0
        CACHE.mkdir(parents=True, exist_ok=True)
        self.usage = json.loads(USAGE.read_text()) if USAGE.exists() else {}
        self.today = dt.date.today().isoformat()
        self.usage.setdefault(self.today, {"matrix": 0, "snap": 0})

    def post(self, kind: str, url: str, body: dict) -> dict:
        """POST with throttling and quota accounting. kind = "matrix" or "snap"."""
        if kind == "matrix" and self.usage[self.today]["matrix"] >= DAILY_BUDGET:
            raise QuotaReached(f"daily budget of {DAILY_BUDGET} matrix requests used")
        wait = MIN_INTERVAL - (time.monotonic() - self.last)
        if wait > 0:
            time.sleep(wait)
        for attempt in range(3):
            self.last = time.monotonic()
            resp = requests.post(url, json=body, timeout=120,
                                 headers={"Authorization": self.key, "Content-Type": "application/json"})
            self._count(kind)
            if resp.status_code in (403, 429) and "quota" in resp.text.lower():
                raise QuotaReached(f"ORS quota message: {resp.text[:200]}")
            if resp.status_code == 429:   # per-minute limit: back off and retry
                log.warning("  rate limited; waiting 60 s")
                time.sleep(60)
                continue
            if resp.status_code >= 500 and attempt < 2:
                log.warning("  ORS %s; retrying", resp.status_code)
                time.sleep(10)
                continue
            if not resp.ok:
                raise RuntimeError(f"ORS {kind} error {resp.status_code}: {resp.text[:300]}")
            return resp.json()
        raise RuntimeError(f"ORS {kind} failed after retries")

    def _count(self, kind: str) -> None:
        """Count every request sent (even failed ones count against ORS quota) and persist."""
        self.used[kind] += 1
        self.usage[self.today][kind] += 1
        USAGE.write_text(json.dumps(self.usage, indent=1))


def snap(client: OrsClient, name: str, points: dict[str, tuple[float, float]]) -> dict[str, list]:
    """Snap {id: (lon, lat)} to roads, cached in data/raw/ors/snapped_<name>.json.

    Points ORS can't snap within SNAP_RADIUS_M keep their original location.
    """
    path = CACHE / f"snapped_{name}.json"
    cached = json.loads(path.read_text()) if path.exists() else {}
    todo = [k for k in points if k not in cached]
    for i in range(0, len(todo), 5000):
        chunk = todo[i:i + 5000]
        log.info("Snapping %d %s points to roads", len(chunk), name)
        out = client.post("snap", f"{BASE}/snap/driving-car/json",
                          {"locations": [list(points[k]) for k in chunk], "radius": SNAP_RADIUS_M})
        for k, loc in zip(chunk, out["locations"]):
            cached[k] = loc["location"] if loc else list(points[k])
        path.write_text(json.dumps(cached))
    return {k: cached[k] for k in points}


def shortlist(engine: Engine, states_fips: list[str]):
    """Start point per county, and its PER_SIZE nearest urban areas per size class (straight line)."""
    with engine.begin() as conn:
        conn.execute(text("""
            CREATE TABLE IF NOT EXISTS town_points AS
            SELECT uace, name, pop, ST_PointOnSurface(geom) AS pt FROM towns;
            CREATE INDEX IF NOT EXISTS town_points_pt_idx ON town_points USING gist (pt);"""))
        origins = conn.execute(text("""
            SELECT c.geoid, ST_X(o.pt), ST_Y(o.pt)
            FROM counties c
            LEFT JOIN county_popcenters pc USING (geoid)
            CROSS JOIN LATERAL (SELECT COALESCE(pc.geom, ST_PointOnSurface(c.geom)) AS pt) o
            WHERE c.statefp = ANY(:f) ORDER BY c.geoid"""), {"f": states_fips}).all()
        cands = {}
        for size, minpop in SIZES.items():
            rows = conn.execute(text("""
                SELECT c.geoid, t.uace
                FROM counties c
                LEFT JOIN county_popcenters pc USING (geoid)
                CROSS JOIN LATERAL (
                    SELECT uace FROM town_points
                    WHERE pop >= :minpop
                    ORDER BY pt <-> COALESCE(pc.geom, ST_PointOnSurface(c.geom))
                    LIMIT :k) t
                WHERE c.statefp = ANY(:f)"""), {"minpop": minpop, "k": PER_SIZE.get(size, 5), "f": states_fips}).all()
            for geoid, uace in rows:
                cands.setdefault(geoid, set()).add(uace)
        towns = {u: (x, y) for u, x, y in conn.execute(text("SELECT uace, ST_X(pt), ST_Y(pt) FROM town_points"))}
    return {g: (x, y) for g, x, y in origins}, cands, towns


def load_results(results=None) -> tuple[dict[str, dict], set[str]]:
    """Counties already routed in earlier runs (resume support), and which were already retried.

    Later lines win, so a retry line replaces the county's first result. `results` defaults to
    the towns-and-cities file; hospitals.py passes its own.
    """
    results = results or RESULTS
    out, retried = {}, set()
    if not results.exists():
        return out, retried
    for line in results.read_text().splitlines():
        if line.strip():
            rec = json.loads(line)
            out[rec["geoid"]] = rec["seconds"]
            if rec.get("retry"):
                retried.add(rec["geoid"])
    return out, retried


def all_unreachable(secs: dict) -> bool:
    """True when ORS found no route to any town, usually because the start point
    was snapped onto a road piece that isn't connected to the main network."""
    return all(s is None for s in secs.values())


def route_batches(client: OrsClient, geoids: list[str], starts: dict, snapped_t: dict,
                  cands: dict, done: dict, retry: bool | set = False, batch_size: int = BATCH,
                  merge: bool = False, results=None) -> None:
    """Send matrix requests for `geoids` (up to batch_size per request) and append results.

    cands[g] = the towns to route county g to. merge=True adds the new times to the
    county's earlier ones (used when new size classes add destinations). retry = True
    marks every line as a retry; a set marks only those counties (keeps the flag on merge).
    """
    with open(results or RESULTS, "a") as out:
        i = 0
        while i < len(geoids):
            # Grow the batch up to batch_size counties while staying under MAX_PAIRS.
            batch, dests = [], []
            while i < len(geoids) and len(batch) < batch_size:
                g = geoids[i]
                new = sorted(set(dests) | cands[g])
                if batch and (len(batch) + 1) * len(new) > MAX_PAIRS:
                    break
                batch.append(g); dests = new; i += 1
            locations = [starts[g] for g in batch] + [snapped_t[u] for u in dests]
            body = {"locations": locations, "sources": list(range(len(batch))),
                    "destinations": list(range(len(batch), len(locations))), "metrics": ["duration"]}
            resp = client.post("matrix", f"{BASE}/matrix/driving-car/json", body)
            for row, g in enumerate(batch):
                secs = {u: resp["durations"][row][col] for col, u in enumerate(dests) if u in cands[g]}
                if merge:
                    secs = {**done[g], **secs}
                done[g] = secs
                rec = {"geoid": g, "seconds": secs}
                if retry is True or (isinstance(retry, set) and g in retry):
                    rec["retry"] = True
                out.write(json.dumps(rec) + "\n")
            out.flush()
            if client.used["matrix"] % 25 == 0:
                log.info("  %d counties routed this run (%d requests)", len(done), client.used["matrix"])


def route(engine: Engine, states_fips: list[str]) -> dict[str, dict]:
    """Route every county not yet in the results file; stop cleanly at the quota.

    Counties whose routes all came back empty get one retry from their original
    (unsnapped) start point, since a bad snap is the usual cause.
    """
    done, retried = load_results()
    origins, cands, towns = shortlist(engine, states_fips)
    todo = [g for g in origins if g not in done]
    stuck = [g for g in origins if g in done and g not in retried and all_unreachable(done[g])]
    # Counties routed before a size class was added: route only their new destinations.
    extend = {g: cands[g] - set(done[g]) for g in origins if g in done and cands[g] - set(done[g])}
    if not todo and not stuck and not extend:
        log.info("Drive times: all %d counties already routed (0 requests)", len(origins))
        return done
    client = OrsClient()
    log.info("Drive times: %d counties to route, %d to retry, %d to extend with new city sizes, %d cached; "
             "today's matrix requests so far: %d",
             len(todo), len(stuck), len(extend), len(done), client.usage[client.today]["matrix"])
    try:
        needed = sorted({u for g in todo + stuck for u in cands[g]} | {u for us in extend.values() for u in us})
        snapped_t = snap(client, "towns", {u: towns[u] for u in needed})
        if todo:
            snapped_o = snap(client, "origins", {g: origins[g] for g in todo})
            route_batches(client, todo, snapped_o, snapped_t, cands, done)
            stuck += [g for g in todo if all_unreachable(done[g])]
        if stuck:
            log.info("Retrying %d counties with no reachable towns from their unsnapped start points", len(stuck))
            route_batches(client, stuck, {g: list(origins[g]) for g in stuck}, snapped_t, cands, done, retry=True)
            still = [g for g in stuck if all_unreachable(done[g])]
            log.info("  retry fixed %d of %d; still unroutable: %s", len(stuck) - len(still), len(stuck), still or "none")
        if extend:
            # Same start points as the first routing: unsnapped for counties that needed the retry.
            gs = sorted(extend)
            snapped_o = snap(client, "origins", {g: origins[g] for g in gs})
            starts = {g: list(origins[g]) if g in retried else snapped_o[g] for g in gs}
            log.info("Extending %d counties with %d new county-to-city pairs (%d counties per request)",
                     len(gs), sum(len(v) for v in extend.values()), EXTEND_BATCH)
            route_batches(client, gs, starts, snapped_t, extend, done, retry=retried,
                          batch_size=EXTEND_BATCH, merge=True)
    except QuotaReached as exc:
        log.warning("Stopping cleanly: %s. %d of %d counties routed; run again tomorrow to finish.",
                    exc, len([g for g in origins if g in done]), len(origins))
    finally:
        log.info("ORS requests this run: %d matrix, %d snap (today total: %d matrix)",
                 client.used["matrix"], client.used["snap"], client.usage[client.today]["matrix"])
    return done


def load(engine: Engine, states_fips: list[str]) -> None:
    """Route (cached/resumable), then store minutes to the nearest town of each size."""
    done = route(engine, states_fips)
    with engine.begin() as conn:
        pops = dict(conn.execute(text("SELECT uace, pop FROM towns")).all())
        names = dict(conn.execute(text("SELECT uace, name FROM towns")).all())
        conn.execute(text("DELETE FROM county_drive WHERE left(geoid, 2) = ANY(:f)"), {"f": states_fips})
        rows = []
        for geoid, secs in done.items():
            if geoid[:2] not in states_fips:
                continue
            for size, minpop in SIZES.items():
                reachable = [(s, u) for u, s in secs.items() if s is not None and pops.get(u, 0) >= minpop]
                if reachable:
                    s, u = min(reachable)
                    rows.append({"g": geoid, "size": size, "m": s / 60, "town": names.get(u)})
        if rows:
            conn.execute(text("INSERT INTO county_drive (geoid, size_class, minutes, town_name) "
                              "SELECT :g, :size, :m, :town WHERE EXISTS (SELECT 1 FROM counties WHERE geoid = :g)"), rows)
    log.info("Drive times stored for %d counties", len({r['g'] for r in rows}))
