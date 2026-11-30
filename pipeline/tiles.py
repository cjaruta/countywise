"""Build web/data/counties.pmtiles from county shapes with tippecanoe.

PMTiles is a single-file archive of vector tiles: the map downloads only the
tiles for the area and zoom on screen, with coarse shapes when zoomed out and
detailed ones when zoomed in. That keeps the whole-country map fast, unlike a
25 MB GeoJSON file that must load completely first. tippecanoe runs in Docker
(docker/tippecanoe.Dockerfile), so nothing needs installing on the host.
"""

import logging
import os
import subprocess
from pathlib import Path

log = logging.getLogger(__name__)

IMAGE = "homestead-tippecanoe:2.75.1"
DOCKERFILE = "docker/tippecanoe.Dockerfile"


def ensure_image() -> None:
    """Build the tippecanoe image once if it isn't present."""
    found = subprocess.run(["docker", "image", "inspect", IMAGE], capture_output=True).returncode == 0
    if not found:
        log.info("Building %s (one-time, about a minute)", IMAGE)
        subprocess.run(["docker", "build", "-q", "-t", IMAGE, "-f", DOCKERFILE, "docker/"], check=True)


def build(geojson: Path, out: Path, layer: str = "counties",
          props: tuple[str, ...] = ("geoid", "full_name", "state_abbr")) -> None:
    """Run tippecanoe on `geojson` (EPSG:4326) and write `out` (.pmtiles).

    Used for counties.pmtiles and states.pmtiles (layer "states").

    Options, in plain English:
      -l <layer>                   layer name the map refers to
      -Z 2 -z 10                   zoom levels 2 (country) to 10 (county detail)
      --detect-shared-borders      simplify neighbors' shared edges identically (no slivers or gaps)
      --no-tiny-polygon-reduction  never drop small counties (e.g. Virginia's cities) when zoomed out
      --no-feature-limit / --no-tile-size-limit  keep every county in every tile
      -y ...                       keep only these properties (the numbers live in metrics.json)
    """
    ensure_image()
    root = Path.cwd()
    cmd = [
        "docker", "run", "--rm", "-u", f"{os.getuid()}:{os.getgid()}", "-v", f"{root}:/work", IMAGE,
        "-o", str(out), "--force", "-l", layer, "-Z", "2", "-z", "10",
        "--detect-shared-borders", "--no-tiny-polygon-reduction",
        "--no-feature-limit", "--no-tile-size-limit",
        *[a for p in props for a in ("-y", p)],
        "--quiet", str(geojson),
    ]
    subprocess.run(cmd, check=True)
    log.info("Wrote %s (%.1f MB)", out, out.stat().st_size / 1e6)
