"""Pipeline orchestrator: download (cached) -> load -> metrics -> export."""

import argparse
import logging
import time

from pipeline import export, metrics, zonal
from pipeline.db import get_engine
from pipeline.sources import acag, acs, bls, census, chr, drivetime, drought, epa, ers, fcc, fema, fbi, gridmet, homevalue, hospitals, hud, nass, nassland, noaa, nsrdb, padus, popest, prism, ssurgo, statedata, terrain, urban, water, wiki
from pipeline.sql import run_sql_file
from pipeline.states import CONUS_STATES, parse_states

log = logging.getLogger("pipeline")


def main() -> None:
    """Parse the state list and run each stage in order, timing each one."""
    parser = argparse.ArgumentParser(description="Run the Countywise pipeline.")
    parser.add_argument("--states", default="TN", help='e.g. "TN ME" or "ALL"')
    parser.add_argument("--only", default="", help='run just these stages, e.g. "metrics export"')
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s", datefmt="%H:%M:%S")

    states = parse_states(args.states)
    engine = get_engine()
    log.info("States: %s", ", ".join(states))

    stages = [
        ("download", lambda: (census.download(), prism.download(), nsrdb.download(),
                                  noaa.download(), gridmet.download(),
                                  popest.download(), ers.download(), acs.download(),
                                  fema.download(), nass.download(), urban.download(),
                                  chr.download(), fbi.download(), water.download(),
                                  statedata.download(), padus.download(), hud.download(), homevalue.download(), epa.download(), hospitals.download(), nassland.download(), zonal.download_people())),
        ("schema", lambda: [run_sql_file(engine, f) for f in ("schema.sql", "functions.sql", "income_tax.sql")]),
        ("load", lambda: census.load(engine, states)),
        ("precipitation", lambda: prism.load(engine, states)),
        ("solar", lambda: nsrdb.load(engine, states)),
        ("frost", lambda: gridmet.load(engine, states)),
        ("noaa", lambda: noaa.load(engine)),
        ("population", lambda: popest.load(engine)),
        ("rucc", lambda: ers.load(engine)),
        ("acs", lambda: acs.load(engine)),
        ("hud", lambda: hud.load(engine)),   # HUD Fair Market Rents FY2026
        ("homevalue", lambda: homevalue.load(engine)),   # Zillow ZHVI, else ACS x FHFA growth (after acs)
        ("bls", lambda: bls.load(engine)),   # BLS county unemployment 2025 (API; BLS_API_KEY in .env)
        ("hazards", lambda: fema.load(engine)),
        ("health", lambda: chr.load(engine)),
        ("airsat", lambda: acag.load(engine, states)),   # satellite PM2.5 2022-2024 (hand-downloaded)
        ("broadband", lambda: fcc.load(engine)),   # FCC broadband availability (hand-downloaded zip)
        ("crime", lambda: fbi.load(engine)),
        ("drinkingwater", lambda: epa.load(engine)),   # EPA SDWIS, people on systems with health violations
        ("water", lambda: water.load(engine)),
        ("drought", lambda: drought.load(engine, states)),
        ("agriculture", lambda: nass.load(engine)),
        ("farmtrend", lambda: nassland.load(engine)),   # 2022 farmland values x state growth to the latest survey
        ("remoteness", lambda: urban.load(engine)),
        ("soil", lambda: ssurgo.load(engine, states)),
        ("terrain", lambda: terrain.load(engine, states)),
        ("publicland", lambda: padus.load(engine, states)),   # PAD-US 4.1 public land share
        ("drivetime", lambda: drivetime.load(engine, [CONUS_STATES[s] for s in states])),
        ("hospitals", lambda: hospitals.load(engine)),   # drive minutes to the nearest ER hospital (ORS)
        ("metrics", lambda: metrics.build(engine)),
        # State card: outlines, cities, vote, hand-entered facts, county roll-ups.
        ("states", lambda: (statedata.load(engine), run_sql_file(engine, "state_facts.sql"),
                            run_sql_file(engine, "state_metrics.sql"))),
        ("export", lambda: export.export(engine, states)),
        ("bios", lambda: wiki.load(engine, states)),   # county bios picked from Wikipedia (CC BY-SA)
    ]
    only = args.only.split()
    unknown = [o for o in only if o not in {n for n, _ in stages}]
    if unknown:
        raise SystemExit(f"Unknown stage(s): {unknown}. Stages: {[n for n, _ in stages]}")
    for name, step in stages:
        if only and name not in only:
            continue
        start = time.perf_counter()
        log.info("== %s ==", name)
        step()
        log.info("   %s done in %.1fs", name, time.perf_counter() - start)


if __name__ == "__main__":
    main()
