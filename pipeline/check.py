"""Sanity checks on real outputs (run by `make check`).

We check the data itself (counts, nulls, ranges, known counties) instead of
writing unit tests. Each milestone adds checks here.
"""

import sys

from sqlalchemy import text

from pipeline.db import get_engine


def check_database() -> None:
    """Confirm we can connect and that the PostGIS extension is installed."""
    with get_engine().connect() as conn:
        pg = conn.execute(text("SHOW server_version")).scalar()
        postgis = conn.execute(text("SELECT postgis_lib_version()")).scalar()
    print(f"[ok] connected to PostgreSQL {pg}")
    print(f"[ok] PostGIS {postgis} installed")


def main() -> int:
    """Run every check; return a non-zero exit code on the first failure."""
    try:
        check_database()
    except Exception as exc:  # report any failure plainly, then fail the make target
        print(f"[FAIL] {exc}")
        print("Is the database running? Try `make db-up`.")
        return 1
    print("All checks passed.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
