"""NOAA 1991-2020 station normals: the answer key for our climate grids.

- Frost: each station's median growing season at 32 F (field
  ANN-TMIN-PRBGSL-T32FP50) goes into `noaa_frost_stations`; make check samples our
  gridMET-derived grid at every station.
- Rain and temperature: annual precipitation (ANN-PRCP-NORMAL, inches) and the
  July mean high and January mean low (MLY-TMAX-NORMAL / MLY-TMIN-NORMAL, F) go into
  `noaa_climate_stations`; make check samples the PRISM rasters at every station.
  PRISM is itself fitted to these stations, so this catches errors in our own
  handling (units, files, months), not PRISM's independent accuracy.
Public domain.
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
MONTHLY_URL = ("https://www.ncei.noaa.gov/data/normals-monthly/1991-2020/archive/"
               "us-climate-normals_1991-2020_v1.0.1_monthly_multivariate_by-station_c20230404.tar.gz")
MONTHLY_TAR = RAW_DIR / "noaa" / "normals_1991_2020_monthly.tar.gz"
# Rough CONUS box; Alaska, Hawaii and territories fall outside it.
LAT_RANGE, LON_RANGE = (24.0, 50.0), (-125.0, -66.0)


def download() -> None:
    """Fetch the annual/seasonal (54 MB) and monthly (30 MB) station normals, skipped if cached."""
    fetch(URL, TAR_PATH)
    fetch(MONTHLY_URL, MONTHLY_TAR)


def _num(row: dict, field: str) -> float | None:
    """A normal's value, or None for blank or NOAA's negative "not computed" codes (-7777...)."""
    try:
        v = float(row.get(field) or "")
    except ValueError:
        return None
    return None if v <= -7777 else v


def _conus(lat: float, lon: float) -> bool:
    return LAT_RANGE[0] < lat < LAT_RANGE[1] and LON_RANGE[0] < lon < LON_RANGE[1]


def read_climate_stations() -> list[dict]:
    """Per CONUS station: annual precipitation, July mean high, January mean low (any may be None)."""
    out = {}
    with tarfile.open(TAR_PATH) as tar:
        for member in tar:
            if member.name.endswith(".csv"):
                row = next(csv.DictReader(io.TextIOWrapper(tar.extractfile(member), "utf-8")), None)
                try:
                    lat, lon = float(row["LATITUDE"]), float(row["LONGITUDE"])
                except (TypeError, KeyError, ValueError):
                    continue
                if _conus(lat, lon):
                    out[row["STATION"]] = {"id": row["STATION"], "lat": lat, "lon": lon,
                                           "prcp": _num(row, "ANN-PRCP-NORMAL"), "tmax7": None, "tmin1": None}
    with tarfile.open(MONTHLY_TAR) as tar:
        for member in tar:
            if not member.name.endswith(".csv"):
                continue
            for row in csv.DictReader(io.TextIOWrapper(tar.extractfile(member), "utf-8")):
                try:
                    lat, lon = float(row["LATITUDE"]), float(row["LONGITUDE"])
                except (KeyError, ValueError):
                    break
                if not _conus(lat, lon):
                    break
                st = out.setdefault(row["STATION"], {"id": row["STATION"], "lat": lat, "lon": lon,
                                                     "prcp": None, "tmax7": None, "tmin1": None})
                if row["DATE"] == "07":
                    st["tmax7"] = _num(row, "MLY-TMAX-NORMAL")
                elif row["DATE"] == "01":
                    st["tmin1"] = _num(row, "MLY-TMIN-NORMAL")
    return [s for s in out.values() if any(s[k] is not None for k in ("prcp", "tmax7", "tmin1"))]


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
    climate = read_climate_stations()
    with engine.begin() as conn:
        conn.execute(text("DROP TABLE IF EXISTS noaa_climate_stations"))
        conn.execute(text("""CREATE TABLE noaa_climate_stations (
            station_id text PRIMARY KEY, ann_prcp_in double precision,
            jul_tmax_f double precision, jan_tmin_f double precision, geom geometry(Point, 4326))"""))
        conn.execute(text(
            "INSERT INTO noaa_climate_stations VALUES (:id, :prcp, :tmax7, :tmin1, "
            "ST_SetSRID(ST_MakePoint(:lon, :lat), 4326))"), climate)
    log.info("Loaded %d NOAA stations with rain or temperature normals", len(climate))
