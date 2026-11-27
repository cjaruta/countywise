"""NOAA 1991-2020 station normals: the answer key for our frost-free days grid.

Each station's median growing season at 32 F (field ANN-TMIN-PRBGSL-T32FP50)
is loaded into `noaa_frost_stations`. make check samples our gridMET-derived
grid at every station and reports the error. Public domain.
"""

import csv
import io
import logging
import tarfile

from sqlalchemy import Engine, text

from pipeline.download import RAW_DIR, fetch

log = logging.getLogger(__name__)

URL = ("https://www.ncei.noaa.gov/data/normals-annualseasonal/1991-2020/archive/"
       "us-climate-normals_1991-2020_v1.0.1_annualseasonal_multivariate_by-station_c20230404.tar.gz")
TAR_PATH = RAW_DIR / "noaa" / "normals_1991_2020_annualseasonal.tar.gz"
FIELD = "ANN-TMIN-PRBGSL-T32FP50"
# Rough CONUS box; Alaska, Hawaii and territories fall outside it.
LAT_RANGE, LON_RANGE = (24.0, 50.0), (-125.0, -66.0)


def download() -> None:
    """Fetch the station normals archive (54 MB, skipped if cached)."""
    fetch(URL, TAR_PATH)


def read_stations() -> list[dict]:
    """Read every station CSV inside the tarball and keep CONUS stations with a value.

    NOAA uses negative codes (e.g. -7777) for "not computed", so negatives are skipped.
    """
    stations = []
    with tarfile.open(TAR_PATH) as tar:
        for member in tar:
            if not member.name.endswith(".csv"):
                continue
            row = next(csv.DictReader(io.TextIOWrapper(tar.extractfile(member), "utf-8")), None)
            if not row:
                continue
            try:
                value = float(row[FIELD])
                lat, lon = float(row["LATITUDE"]), float(row["LONGITUDE"])
            except (KeyError, ValueError):
                continue
            if value < 0 or not (LAT_RANGE[0] < lat < LAT_RANGE[1] and LON_RANGE[0] < lon < LON_RANGE[1]):
                continue
            stations.append({"id": row["STATION"], "name": row["NAME"], "gsl": value, "lat": lat, "lon": lon})
    return stations


def load(engine: Engine) -> None:
    """Replace the noaa_frost_stations table contents (national, small)."""
    stations = read_stations()
    with engine.begin() as conn:
        conn.execute(text("TRUNCATE noaa_frost_stations"))
        conn.execute(text(
            "INSERT INTO noaa_frost_stations (station_id, name, gsl_days, geom) "
            "VALUES (:id, :name, :gsl, ST_SetSRID(ST_MakePoint(:lon, :lat), 4326))"), stations)
    log.info("Loaded %d NOAA stations with a 32 F growing season", len(stations))
