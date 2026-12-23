"""Local plugin index for the PR 6 browser check (runs on the Mac, next to the app).

  GET /idx/plugins-index.json[.sig]   the index of the current mode: <root>/<mode>/...
  GET /pkgs/<file>.zip                a package
  GET /mode/<name>                    switches the mode (good, bad, unsigned, old, loop, fixed)

Standard library only. Usage: python3 fake_index.py --port 9201 --root <dir>
"""
import argparse
import os
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class Handler(BaseHTTPRequestHandler):
    root = "."
    mode = "good"

    def log_message(self, fmt, *args):
        sys.stderr.write("fake-index: " + (fmt % args) + "\n")

    def _send(self, code, body: bytes, ctype="application/octet-stream"):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _file(self, path):
        if os.path.isfile(path):
            with open(path, "rb") as f:
                self._send(200, f.read())
        else:
            self._send(404, b"not found", "text/plain")

    def do_GET(self):
        p = self.path.split("?")[0]
        if p.startswith("/mode/"):
            Handler.mode = os.path.basename(p)
            self._send(200, Handler.mode.encode(), "text/plain")
        elif p.startswith("/idx/"):
            self._file(os.path.join(self.root, Handler.mode, os.path.basename(p)))
        elif p.startswith("/pkgs/"):
            self._file(os.path.join(self.root, "pkgs", os.path.basename(p)))
        else:
            self._send(404, b"not found", "text/plain")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, required=True)
    ap.add_argument("--root", required=True)
    a = ap.parse_args()
    Handler.root = a.root
    ThreadingHTTPServer(("0.0.0.0", a.port), Handler).serve_forever()


if __name__ == "__main__":
    main()
