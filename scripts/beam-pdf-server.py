#!/usr/bin/env python3
"""beam-pdf-server — laptop-side PDF rasterizer for BEAM (v1.0).

Why: the relay runs on a 2 GB phone (vivo Y11). Rendering PDF pages there
means pdftoppm on an ARM big.LITTLE CPU — ~5-20 s per page for scanned docs,
which felt like a broken viewer. This service runs on the laptop (tailnet,
port 8421, PyMuPDF) and turns the relay's render calls into ~100 ms.

Protocol (deliberately dumb — no upload path, no job queue):
  GET  /health                          -> {"ok": true, "engine": "pymupdf"}
  POST /render?page=N&w=W  (body = PDF) -> image/jpeg
       auth: X-Beam-Token must equal the laptop-ai relay token.

Design rules:
  - stdlib http.server + PyMuPDF (already installed on the laptop).
  - content-addressed page cache in %TEMP%/beam-render, so re-opens are instant
    and repeating the same page over the tailnet costs nothing.
  - renders are independent per request (ThreadingHTTPServer); PyMuPDF opens
    its own document per call, so no shared mutable state.
  - refuses to start without a token (a tailnet-only box is still a box).

Usage:
  python beam-pdf-server.py --token <laptop-ai-token> [--port 8421]
"""

import argparse
import hashlib
import json
import os
import sys
import tempfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

import fitz  # PyMuPDF

CACHE_DIR = os.path.join(tempfile.gettempdir(), "beam-render")
PREVIEW_WIDTHS = (360, 760)
MAX_BODY = 60 * 1024 * 1024  # a 60 MB PDF is the ceiling; BEAM caps uploads lower


def render_page(pdf_bytes, page, width):
    """Render one 1-based page to JPEG bytes, caching on a content hash."""
    if width not in PREVIEW_WIDTHS:
        width = 760
    key = hashlib.sha1(pdf_bytes).hexdigest()[:20]
    os.makedirs(CACHE_DIR, exist_ok=True)
    cache = os.path.join(CACHE_DIR, "%s.n%d.w%d.jpg" % (key, page, width))
    if os.path.isfile(cache) and os.path.getsize(cache) > 500:
        with open(cache, "rb") as f:
            return f.read()
    doc = fitz.open(stream=pdf_bytes, filetype="pdf")
    try:
        if page < 1 or page > doc.page_count:
            raise ValueError("page %d out of range (1..%d)" % (page, doc.page_count))
        pg = doc.load_page(page - 1)
        zoom = float(width) / float(pg.rect.width or 1)
        pix = pg.get_pixmap(matrix=fitz.Matrix(zoom, zoom), alpha=False)
        try:
            data = pix.tobytes("jpeg", jpg_quality=82)
        except TypeError:  # older PyMuPDF signature
            data = pix.tobytes("jpeg")
    finally:
        doc.close()
    tmp = cache + ".tmp"
    with open(tmp, "wb") as f:
        f.write(data)
    os.replace(tmp, cache)
    # cheap cache trim: keep the newest 400 pages
    try:
        files = sorted(
            (os.path.join(CACHE_DIR, n) for n in os.listdir(CACHE_DIR)),
            key=lambda p: os.path.getmtime(p),
        )
        for p in files[:-400]:
            os.unlink(p)
    except OSError:
        pass
    return data


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    token = ""

    def log_message(self, fmt, *args):
        pass  # quiet: the watchdog log is the record

    def _send_json(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _authed(self):
        return bool(self.token) and self.headers.get("X-Beam-Token", "") == self.token

    def do_GET(self):
        u = urlparse(self.path)
        if u.path == "/health":
            self._send_json(200, {"ok": True, "engine": "pymupdf"})
            return
        self._send_json(404, {"error": "not found"})

    def do_POST(self):
        if not self._authed():
            self._send_json(401, {"error": "bad token"})
            return
        u = urlparse(self.path)
        if u.path != "/render":
            self._send_json(404, {"error": "not found"})
            return
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length <= 0 or length > MAX_BODY:
            self._send_json(400, {"error": "bad body size"})
            return
        pdf = self.rfile.read(length)
        q = parse_qs(u.query)
        try:
            page = max(1, int((q.get("page") or ["1"])[0]))
            width = int((q.get("w") or ["760"])[0])
        except ValueError:
            self._send_json(400, {"error": "bad page/width"})
            return
        try:
            img = render_page(pdf, page, width)
        except Exception as e:
            self._send_json(422, {"error": str(e)[:160]})
            return
        self.send_response(200)
        self.send_header("Content-Type", "image/jpeg")
        self.send_header("Content-Length", str(len(img)))
        self.send_header("Cache-Control", "max-age=86400")
        self.end_headers()
        self.wfile.write(img)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=int(os.environ.get("BEAM_RENDER_PORT", "8421")))
    ap.add_argument("--token", default=os.environ.get("BEAM_RENDER_TOKEN", ""))
    ap.add_argument("--host", default="0.0.0.0")
    args = ap.parse_args()
    if not args.token:
        sys.exit("refusing to start without --token (set BEAM_RENDER_TOKEN)")
    Handler.token = args.token
    srv = ThreadingHTTPServer((args.host, args.port), Handler)
    srv.daemon_threads = True
    print(json.dumps({"ok": True, "port": args.port, "engine": "pymupdf",
                      "cache": CACHE_DIR}), flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()
