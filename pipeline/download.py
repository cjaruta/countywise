"""Cached downloads: every source file is fetched once into data/raw/."""

import logging
from pathlib import Path

import requests

log = logging.getLogger(__name__)

RAW_DIR = Path("data/raw")


def fetch(url: str, dest: Path) -> Path:
    """Download url to dest unless it is already there.

    Writes to a ".part" file first and renames on success, so an interrupted
    download is never mistaken for a finished, cached one.
    """
    if dest.exists():
        log.info("Cached: %s", dest)
        return dest
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_suffix(dest.suffix + ".part")
    log.info("Downloading %s", url)
    with requests.get(url, stream=True, timeout=60) as resp:
        resp.raise_for_status()
        with open(tmp, "wb") as f:
            for chunk in resp.iter_content(chunk_size=1 << 20):
                f.write(chunk)
    tmp.rename(dest)
    log.info("Saved %s (%.1f MB)", dest, dest.stat().st_size / 1e6)
    return dest
