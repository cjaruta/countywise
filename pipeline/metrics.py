"""Build the county_metrics table from the loaded source tables."""

from sqlalchemy import Engine

from pipeline.sql import run_sql_file


def build(engine: Engine) -> None:
    """Pivot raw metrics into county_metrics, then compute 0-100 sub-scores."""
    run_sql_file(engine, "metrics.sql")
    run_sql_file(engine, "percentiles.sql")
    run_sql_file(engine, "scores.sql")
