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
    # Hand the file to psycopg directly with no parameters. That way '%' in the
    # SQL (e.g. "90%" in a comment, or the modulo operator) is never mistaken
    # for a parameter placeholder, and multi-statement files work.
    with engine.begin() as conn:
        conn.connection.driver_connection.execute(path.read_text())
