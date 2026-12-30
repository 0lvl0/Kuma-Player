"""Real Engine.IO 3 polling verifies the socketio-jwt-auth query convention."""
from __future__ import annotations

import json
import os
import socketserver
import threading
import unittest
from pathlib import Path
from urllib.parse import parse_qs
from wsgiref.simple_server import WSGIRequestHandler, WSGIServer

import socketio

from nas_downloader.config import Config
from nas_downloader.remote import Kikoeru


class ThreadedServer(socketserver.ThreadingMixIn, WSGIServer):
    daemon_threads = True

    def shutdown_request(self, request):
        if os.name == "nt":
            # Match the HTTP fixture: avoid Windows loopback resets while the
            # polling client is still reading the completed response.
            try:
                request.settimeout(1)
                while request.recv(4096):
                    pass
            except OSError:
                pass
        super().shutdown_request(request)

    def server_bind(self):
        socketserver.TCPServer.server_bind(self)
        self.server_name = self.server_address[0]
        self.server_port = self.server_address[1]
        self.setup_environ()


class QuietHandler(WSGIRequestHandler):
    def log_message(self, *_):
        pass


class KikoeruSocketTests(unittest.TestCase):
    def test_real_eio3_handshake_uses_auth_token_and_scans_after_authorization(self):
        # Deliberately synthetic. Never load deployment secrets in this test.
        credential = "synthetic-socket-credential-for-test-only"
        indexed = threading.Event()
        observed = {"connections": 0, "authorized": 0, "scans": 0, "queries": []}
        lock = threading.Lock()
        # Engine.IO 3's optional monitor thread has no shutdown method; the short
        # test explicitly closes sessions instead of starting that permanent loop.
        sio = socketio.Server(async_mode="threading", logger=False, engineio_logger=False,
                              monitor_clients=False, ping_interval=1, ping_timeout=2)

        @sio.event
        def connect(sid, environ):
            query = parse_qs(environ.get("QUERY_STRING", ""))
            # Matches NAS socketio-jwt-auth: query.auth_token, never query.token.
            authorized = query.get("auth_token") == [credential] and "token" not in query
            with lock:
                observed["connections"] += 1
                observed["authorized"] += int(authorized)
            if not authorized:
                return False
            sio.emit("success", {"ok": True}, room=sid)

        @sio.on("PERFORM_SCAN")
        def scan(sid, *_):
            with lock:
                observed["scans"] += 1
            indexed.set()

        def reply(start, status, payload):
            body = json.dumps(payload).encode()
            start(status, [("Content-Type", "application/json"), ("Content-Length", str(len(body)))])
            return [body]

        def rest(environ, start):
            path = environ.get("PATH_INFO")
            if path == "/api/auth/me":
                length = int(environ.get("CONTENT_LENGTH") or 0)
                payload = json.loads(environ["wsgi.input"].read(length))
                if payload != {"name": "admin", "password": credential}:
                    return reply(start, "401 Unauthorized", {})
                return reply(start, "200 OK", {"token": credential})
            if environ.get("HTTP_AUTHORIZATION") != "Bearer " + credential:
                return reply(start, "401 Unauthorized", {})
            if path == "/api/work/123456":
                return reply(start, "200 OK" if indexed.is_set() else "404 Not Found", {"id": 123456} if indexed.is_set() else {})
            return reply(start, "404 Not Found", {})

        socket_app = socketio.WSGIApp(sio, rest)

        def application(environ, start):
            if environ.get("PATH_INFO", "").startswith("/socket.io"):
                query = parse_qs(environ.get("QUERY_STRING", ""))
                # Record only field names and protocol values; no credential data.
                with lock:
                    observed["queries"].append({"fields": set(query), "EIO": query.get("EIO"), "transport": query.get("transport")})
            return socket_app(environ, start)

        server = ThreadedServer(("127.0.0.1", 0), QuietHandler)
        server.set_app(application)
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        thread.start()
        config = Config(library=Path("/unused"), staging=Path("/unused"), data=Path("/unused"), token=credential,
                        kikoeru_url="http://127.0.0.1:" + str(server.server_port), kikoeru_username="admin",
                        kikoeru_password=credential, scan_timeout=10)
        client = Kikoeru(config)
        try:
            self.assertTrue(client.scan_and_wait("RJ123456", lambda: None))
            self.assertTrue(indexed.is_set())
            self.assertEqual(observed["connections"], 1)
            self.assertEqual(observed["authorized"], 1)
            self.assertEqual(observed["scans"], 1)
            self.assertGreaterEqual(len(observed["queries"]), 2)
            for query in observed["queries"]:
                self.assertIn("auth_token", query["fields"])
                self.assertNotIn("token", query["fields"])
                self.assertEqual(query["EIO"], ["3"])
                self.assertEqual(query["transport"], ["polling"])
        finally:
            client.session.close()
            for session in list(sio.eio.sockets.values()):
                session.close(wait=False, abort=True)
            server.shutdown()
            server.server_close()
            thread.join(timeout=2)


if __name__ == "__main__":
    unittest.main()
