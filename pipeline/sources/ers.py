"""USDA ERS Rural-Urban Continuum Codes 2023 (criterion 6).

Codes 1-3 are metro counties by metro size; 4-9 are nonmetro, from most
urban and metro-adjacent (4) to completely rural and not adjacent (9).
Public domain.
"""

import pandas as pd
from sqlalchemy import Engine

from pipeline import values as raw
from pipeline.download import RAW_DIR, fetch

URL = "https://ers.usda.gov/sites/default/files/_laserfiche/DataFiles/53251/Ruralurbancontinuumcodes2023.csv"
CSV_PATH = RAW_DIR / "ers" / "Ruralurbancontinuumcodes2023.csv"


def download() -> None:
    """Fetch the RUCC file (0.6 MB, skipped if cached)."""
    fetch(URL, CSV_PATH)


def load(engine: Engine) -> None:
    """The file is "long" (FIPS, Attribute, Value); keep the RUCC_2023 rows."""
    df = pd.read_csv(CSV_PATH, dtype={"FIPS": str}, encoding="latin-1")
    rucc = df[df["Attribute"] == "RUCC_2023"].set_index("FIPS")["Value"].astype(float)
    rucc.index = rucc.index.str.zfill(5)
    raw.save(engine, "rucc_2023", rucc)
