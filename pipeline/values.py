"""Write per-county raw values into the long table `raw_values`.

Every source, raster or table, ends up as rows of (geoid, metric, value).
sql/metrics.sql then pivots them into one column per metric in county_metrics.
One shared write path means adding a criterion never needs a new table.
"""

import logging

import pandas as pd
from sqlalchemy import Engine, text

log = logging.getLogger(__name__)


def save(engine: Engine, metric: str, values: pd.Series) -> None:
    """Replace this metric's rows for the given counties (index = geoid).

    Only geoids that exist in `counties` are written; sources often cover the
    whole country, and we keep just the states that are loaded.
    """
    with engine.begin() as conn:
        loaded = set(conn.execute(text("SELECT geoid FROM counties")).scalars())
        values = values[values.index.isin(loaded)]
        conn.execute(text("DELETE FROM raw_values WHERE metric = :m AND geoid = ANY(:g)"),
                     {"m": metric, "g": list(values.index)})
        rows = [{"g": g, "m": metric, "v": None if pd.isna(v) else float(v)} for g, v in values.items()]
        if rows:
            conn.execute(text("INSERT INTO raw_values (geoid, metric, value) VALUES (:g, :m, :v)"), rows)
    if len(values):
        log.info("%s: %d counties (%d no data), range %.4g to %.4g",
                 metric, len(values), values.isna().sum(), values.min(), values.max())
    else:
        log.warning("%s: no values for loaded counties", metric)
