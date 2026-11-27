"""Run the SQL files in sql/ so the metric logic stays readable as plain SQL."""

import logging
from pathlib import Path

from sqlalchemy import Engine

log = logging.getLogger(__name__)

SQL_DIR = Path("sql")


def run_sql_file(engine: Engine, name: str) -> None:
    """Execute every statement in sql/<name> inside one transaction."""
    path = SQL_DIR / name
    log.info("Running %s", path)
    # exec_driver_sql sends the file as-is, so multi-statement files work.
    with engine.begin() as conn:
        conn.exec_driver_sql(path.read_text())
