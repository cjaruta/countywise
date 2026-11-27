"""Build the county_metrics table from the loaded source tables."""

from sqlalchemy import Engine

from pipeline.sql import run_sql_file


def build(engine: Engine) -> None:
    """Compute every metric. Each criterion adds its own SQL file in later milestones."""
    run_sql_file(engine, "metrics.sql")
