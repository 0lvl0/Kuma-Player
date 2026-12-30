"""Isolated HTTP Range fixture for the production Swift adapter, simulator only."""
import re
import secrets
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


prefix = f"/kuma/{secrets.token_hex(16)}/"


class Fixture(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        if not self.path.startswith(prefix):
            return self.send_error(404)
        key = self.path[len(prefix):].split("/")[0]
        for code, status in (("1", 401), ("d", 403), ("6", 415), ("7", 422), ("8", 502), ("e", 503), ("9", 504)):
            if key == code * 64:
                return self.send_error(status)
        if key == "f" * 64:
            time.sleep(35)
            return
        if key == "4" * 64:
            self.close_connection = True
            return
        if key in ("a" * 64, "5" * 64):
            data, mime = Path("a.wav"), "audio/wav"
        elif key == "b" * 64:
            data, mime = Path("b.m4a"), "audio/mp4"
        elif key == "c" * 64:
            data, mime = Path("bad.mp3"), "audio/mpeg"
        elif key == "2" * 64:
            data, mime = Path("c.ogg"), "audio/ogg"
        elif key == "3" * 64:
            data, mime = Path("d.wav"), "audio/wav"
        elif self.path == prefix + "image" + "1" * 64 + "/preview.jpg":
            data, mime = Path("cover.jpg"), "image/jpeg"
        else:
            return self.send_error(404)
        request = re.fullmatch(r"bytes=(\d+)-(\d*)", self.headers.get("Range", ""))
        size = data.stat().st_size
        start, end = 0, size - 1
        if request:
            start = int(request[1])
            end = min(int(request[2] or end), end)
        if end < start:
            return self.send_error(416)
        if key == "3" * 64:
            print(f"NATIVE WAV {self.command} {start}-{end}/{size}", flush=True)
        self.send_response(206 if request else 200)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(end - start + 1))
        if request:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.end_headers()
        if self.command == "GET":
            try:
                with data.open("rb") as source:
                    source.seek(start)
                    if key == "5" * 64:
                        self.wfile.write(source.read(min(16, end - start + 1)))
                        self.close_connection = True
                        return
                    while source.tell() <= end:
                        self.wfile.write(source.read(min(131072, end - source.tell() + 1)))
            except (BrokenPipeError, ConnectionResetError):
                pass  # AVPlayer cancels in-flight reads when switching tracks.


with ThreadingHTTPServer(("127.0.0.1", 0), Fixture) as http:
    Path("bad.mp3").write_bytes(b"bad file" * 512)
    Path("Probe.app/base.txt").write_text(f"http://127.0.0.1:{http.server_port}{prefix}")
    http.serve_forever()
