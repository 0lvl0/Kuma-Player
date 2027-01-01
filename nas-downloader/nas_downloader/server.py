from __future__ import annotations

import hmac
import ipaddress
import json
import math
import re
import socket
import threading
from collections import OrderedDict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from socketserver import TCPServer
from time import monotonic

from .config import IPV6_ULA, Config, DownloadError
from .manifest import MAX_REQUEST_BYTES, validate_selection
from .safety import ManifestLimitError, source_url, work_id
from .store import ScopeConflict, Store, ensure_matching_scope, public_job
from .worker import Worker


class Server(ThreadingHTTPServer):
    # server_close joins handlers before the main thread closes SQLite.
    daemon_threads = False
    allow_reuse_address = True

    def __init__(self, address, config: Config, store: Store, worker: Worker):
        if ":" in address[0]:
            ip = ipaddress.IPv6Address(address[0])
            if ip.scope_id or not (ip.is_loopback or ip in IPV6_ULA):
                raise DownloadError("IPv6 监听地址仅支持 ULA 或 ::1。")
            self.address_family = socket.AF_INET6
        self.config = config
        self.store = store
        self.worker = worker
        self.mutations = threading.Lock()
        self.auth_lock = threading.Lock()
        self.failures: OrderedDict[str, tuple[int, float]] = OrderedDict()
        self.expected_auth = ("Bearer " + config.token).encode("utf-8")
        self.connections = threading.BoundedSemaphore(32)
        self.lookups = threading.BoundedSemaphore(6)
        super().__init__(address, Handler)

    def authorize(self, peer: str, supplied: str) -> int | None:
        """Return None on success, 0 on failure or the remaining cooldown in seconds."""
        # Check and update under one lock, without holding it during socket I/O.
        with self.auth_lock:
            now = monotonic()
            count, until = self.failures.get(peer, (0, 0))
            if count >= 8 and until > now:
                return math.ceil(until - now)
            if len(supplied) <= 4096 and hmac.compare_digest(supplied.encode("utf-8"), self.expected_auth):
                self.failures.pop(peer, None)
                return None
            if until <= now:
                self.failures.pop(peer, None)
                if len(self.failures) >= 1024:
                    self.failures.popitem(last=False)
                count, until = 0, now + 60
            self.failures[peer] = (count + 1, until)
            return 0

    def process_request(self, request, client_address):
        if not self.connections.acquire(blocking=False):
            try:
                request.settimeout(0.1)
                request.sendall(b"HTTP/1.1 503 Service Unavailable\r\nRetry-After: 2\r\n"
                                b"Connection: close\r\nContent-Length: 0\r\n\r\n")
            except OSError:
                pass
            self.shutdown_request(request)
            return
        try:
            super().process_request(request, client_address)
        except BaseException:
            self.connections.release()
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self.connections.release()

    def get_request(self):
        sock, address = super().get_request()
        sock.settimeout(10)
        return sock, address

    def server_bind(self):
        # HTTPServer performs a blocking reverse-DNS lookup. No FQDN is needed here.
        TCPServer.server_bind(self)
        self.server_name = self.server_address[0]
        self.server_port = self.server_address[1]


class Handler(BaseHTTPRequestHandler):
    server_version = "KumaNAS"
    sys_version = ""

    def log_message(self, *args):
        # Request paths, credentials and upstream signed URLs must never enter logs.
        pass

    def reply(self, status: int, value, *, retry_after: int | None = None):
        data = json.dumps(value, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        if retry_after is not None:
            self.send_header("Retry-After", str(retry_after))
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(data)
        self.close_connection = True

    def client_key(self) -> str:
        peer = self.client_address[0]
        if peer != self.server.config.trusted_proxy_ip:
            return peer
        forwarded = self.headers.get_all("X-Forwarded-For", [])
        if len(forwarded) != 1 or "%" in forwarded[0]:
            return peer
        try:
            ip = ipaddress.ip_address(forwarded[0].strip())
        except ValueError:
            return peer
        if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
            ip = ip.ipv4_mapped
        return "proxy:" + str(ip)

    def authenticated(self) -> bool:
        retry = self.server.authorize(self.client_key(), self.headers.get("Authorization", ""))
        if retry is None:
            return True
        if retry:
            self.reply(429, {"error": "访问令牌验证失败次数过多，请稍后重试。"}, retry_after=retry)
        else:
            self.reply(401, {"error": "需要有效的下载服务访问令牌。"})
        return False

    def do_GET(self):
        if self.path == "/health":
            self.reply(200, {"ok": True})
            return
        if not self.authenticated():
            return
        if self.path == "/api/status":
            self.reply(200, self.server.worker.snapshot())
        elif self.path == "/api/jobs":
            self.reply(200, self.server.store.public_jobs())
        else:
            self.reply(404, {"error": "接口不存在。"})

    def body(self):
        if self.headers.get("Transfer-Encoding") or self.headers.get_content_type() != "application/json":
            raise DownloadError("请求必须是有明确长度的 JSON。")
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if size < 2 or size > MAX_REQUEST_BYTES:
                raise ValueError()
            data = self.rfile.read(size)
            if len(data) != size:
                raise ValueError()
            result = json.loads(data)
            if not isinstance(result, dict):
                raise ValueError()
            return result
        except (ValueError, UnicodeError, TimeoutError, RecursionError):
            raise DownloadError("请求 JSON 无效或超过大小限制。") from None

    def do_POST(self):
        if not self.authenticated():
            return
        lookup = False
        try:
            payload = self.body()
            if self.path in ("/api/inventory", "/api/preview") or (self.path == "/api/jobs" and "selectedPaths" in payload):
                lookup = self.server.lookups.acquire(blocking=False)
                if not lookup:
                    self.reply(503, {"error": "同时查询的作品过多，请稍后重试。"})
                    return
            # Metadata and inventory requests never hold the mutation lock; a
            # slow source must not block pause/retry of an unrelated download.
            if self.path == "/api/inventory":
                if set(payload) != {"workId"}:
                    raise DownloadError("仓检只需要作品编号。")
                self.reply(200, self.server.worker.inventory(work_id(payload["workId"])))
                return
            if self.path == "/api/preview":
                if set(payload) != {"workId", "sourceUrl"}:
                    raise DownloadError("预览需要作品编号与 ASMR.ONE API 根地址。")
                self.reply(200, self.server.worker.preview(work_id(payload["workId"]), source_url(payload["sourceUrl"])))
                return
            prepared = None
            if self.path == "/api/jobs":
                fields = set(payload)
                if fields not in ({"workId", "sourceUrl"}, {"workId", "sourceUrl", "manifestId", "selectedPaths"}):
                    raise DownloadError("请提供作品编号与来源；选择下载时必须同时提供预览标识和所选路径。")
                code, source = work_id(payload["workId"]), source_url(payload["sourceUrl"])
                expected_id, selected = payload.get("manifestId"), payload.get("selectedPaths")
                if "manifestId" in payload and (expected_id is None or selected is None):
                    raise DownloadError("文件预览标识与所选路径不能为空。")
                selected = validate_selection(expected_id, selected)
                existing = self.server.store.find_work(code)
                if existing:
                    ensure_matching_scope(existing, expected_id, selected)
                    self.reply(200, public_job(existing))
                    return
                if selected is not None:
                    prepared = self.server.worker.prepare_submission(code, source, expected_id, selected)
            with self.server.mutations:
                if self.path == "/api/jobs":
                    if not self.server.store.find_work(code) and self.server.store.count() >= 1000:
                        raise DownloadError("任务记录达到 1000 条，请先由管理员归档历史记录。")
                    job = self.server.store.create(code, source, manifest_id=expected_id, selected_paths=selected, prepared=prepared)
                else:
                    match = re.fullmatch(r"/api/jobs/([0-9a-f-]{36})/(retry|pause)", self.path)
                    if not match:
                        self.reply(404, {"error": "接口不存在。"})
                        return
                    if payload:
                        raise DownloadError("此操作无需额外参数。")
                    job = self.server.store.retry(match[1]) if match[2] == "retry" else self.server.store.pause(match[1])
                self.server.worker.wake.set()
            self.reply(200, public_job(job))
        except ScopeConflict as error:
            self.reply(409, {"error": str(error)})
        except ManifestLimitError as error:
            self.reply(400, {"code": "manifest_limit", "error": str(error)})
        except DownloadError as error:
            self.reply(400, {"error": str(error)})
        except (OSError, ValueError, TypeError):
            self.reply(500, {"error": "下载服务暂时无法处理请求。"})
        finally:
            if lookup:
                self.server.lookups.release()
