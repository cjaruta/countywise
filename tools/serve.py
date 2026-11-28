"""Local static server for web/ with HTTP Range support.

Python's built-in `http.server` ignores "Range: bytes=..." headers and always
sends the whole file. PMTiles depends on range requests (the map fetches just
the bytes for the tiles on screen from one big file), so `make serve` uses this
small subclass instead. GitHub Pages supports ranges natively.

Usage: python tools/serve.py [port] [directory]
"""

import os
import re
import sys
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

RANGE = re.compile(r"bytes=(\d*)-(\d*)$")


class RangeHandler(SimpleHTTPRequestHandler):
    """Serve files normally, but answer single byte-range requests with 206."""

    def end_headers(self):
        # Make the browser re-check files on every load (a quick 304 if unchanged),
        # so edits to app.js / scoring.js / data show up without a hard refresh.
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def send_head(self):
        match = RANGE.match(self.headers.get("Range", ""))
        path = self.translate_path(self.path)
        if not match or not os.path.isfile(path):
            return super().send_head()
        size = os.path.getsize(path)
        start, end = match.groups()
        if start == "":                      # "bytes=-500" means the last 500 bytes
            start, end = max(0, size - int(end)), size - 1
        else:
            start, end = int(start), min(int(end) if end else size - 1, size - 1)
        if start >= size or start > end:
            self.send_error(416, "Requested Range Not Satisfiable")
            return None
        f = open(path, "rb")
        f.seek(start)
        self.send_response(206)
        self.send_header("Content-Type", self.guess_type(path))
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.send_header("Content-Length", str(end - start + 1))
        self.end_headers()
        self._remaining = end - start + 1
        return f

    def copyfile(self, source, outputfile):
        """For range responses, copy only the requested number of bytes."""
        remaining = getattr(self, "_remaining", None)
        if remaining is None:
            return super().copyfile(source, outputfile)
        while remaining > 0:
            chunk = source.read(min(1 << 16, remaining))
            if not chunk:
                break
            outputfile.write(chunk)
            remaining -= len(chunk)
        self._remaining = None


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8000
    directory = sys.argv[2] if len(sys.argv) > 2 else "web"
    handler = partial(RangeHandler, directory=directory)
    print(f"Serving {directory}/ at http://localhost:{port} (with HTTP Range support)")
    ThreadingHTTPServer(("", port), handler).serve_forever()
