"""Pipeline orchestrator: download (cached) -> load -> metrics -> export.

Stub for M0. Each stage gets filled in starting with M1.
"""

import argparse
import logging

log = logging.getLogger("pipeline")


def main() -> None:
    """Parse the state list and run each stage in order."""
    parser = argparse.ArgumentParser(description="Run the Homestead Scout pipeline.")
    parser.add_argument("--states", default="TN", help="Space- or comma-separated state codes")
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s", datefmt="%H:%M:%S")

    states = args.states.replace(",", " ").split()
    log.info("States: %s", ", ".join(states))
    for stage in ("download", "load", "metrics", "export"):
        log.info("Stage %s: not built yet (coming in M1)", stage)


if __name__ == "__main__":
    main()
