from __future__ import annotations

import json
import threading
import time
from urllib.parse import quote, urljoin, urlsplit

import requests

from .config import API_HOSTS, Config, DownloadError, RetryableDownloadError
from .safety import media_url, source_url


class Remote:
    """Use only the selected connection mode for ASMR requests."""
    def __init__(self, config: Config):
        self.config = config
        self.session = requests.Session()
        self.session.trust_env = False
        self.session.headers.update({"User-Agent": "Kuma-NAS-Importer/1.0", "Accept-Encoding": "identity"})
        if config.proxy_url:
            self.session.proxies = {"http": config.proxy_url, "https": config.proxy_url}

    def get(self, url: str, *, headers: dict | None = None):
        if not self.config.proxy_url and not self.config.allow_direct:
            raise DownloadError("未配置专用下载代理，已禁止直连下载。")
        current = media_url(url, self.config.media_hosts)
        for _ in range(6):
            request_headers = dict(headers or {})
            # Credentials are recalculated after each redirect; never forwarded to CDN.
            if self.config.asmr_token and urlsplit(current).hostname in API_HOSTS:
                request_headers["Authorization"] = "Bearer " + self.config.asmr_token
            else:
                request_headers.pop("Authorization", None)
            try:
                response = self.session.get(current, headers=request_headers, timeout=self.config.request_timeout,
                                            stream=True, allow_redirects=False)
            except requests.RequestException:
                raise RetryableDownloadError("无法通过配置的网络连接 ASMR.ONE。") from None
            if response.status_code in (301, 302, 303, 307, 308):
                target = urljoin(current, response.headers.get("Location", ""))
                response.close()
                current = media_url(target, self.config.media_hosts)
                continue
            return response
        raise DownloadError("媒体请求重定向次数过多。")

    def json(self, url: str):
        response = self.get(url)
        try:
            if response.status_code != 200:
                error_type = RetryableDownloadError if response.status_code == 429 or response.status_code >= 500 else DownloadError
                raise error_type(f"ASMR.ONE 请求失败（HTTP {response.status_code}）。")
            chunks, length = [], 0
            for chunk in response.iter_content(64 * 1024):
                length += len(chunk)
                if length > 16 * 1024 ** 2:
                    raise DownloadError("ASMR.ONE 元数据响应过大。")
                chunks.append(chunk)
            try:
                return json.loads(b"".join(chunks))
            except (ValueError, UnicodeError):
                raise DownloadError("ASMR.ONE 返回了无效元数据。") from None
        except requests.RequestException:
            raise RetryableDownloadError("ASMR.ONE 元数据读取中断。") from None
        finally:
            response.close()

    def source_online(self) -> bool:
        try:
            data = self.json(source_url(self.config.api_url) + "/api/works?page=1&pageSize=1")
            return isinstance(data, dict) and isinstance(data.get("works"), list)
        except DownloadError:
            return False


class NoRedirectSession(requests.Session):
    def __init__(self, origin: str):
        super().__init__()
        self.trust_env = False
        self.origin = origin

    def request(self, method, url, **kwargs):
        parsed = urlsplit(url)
        configured = urlsplit(self.origin)
        if (parsed.scheme, parsed.netloc) != (configured.scheme, configured.netloc):
            raise DownloadError("Kikoeru 请求试图离开配置的服务地址。")
        kwargs["allow_redirects"] = False
        return super().request(method, url, **kwargs)


class Kikoeru:
    def __init__(self, config: Config):
        self.config = config
        self.session = NoRedirectSession(config.kikoeru_url)
        self.token = ""
        self.lock = threading.RLock()

    def login(self):
        if not self.config.kikoeru_url:
            raise DownloadError("尚未配置 NAS 的 Kikoeru 地址。")
        if not self.config.kikoeru_username:
            self.token = ""
            return
        try:
            response = self.session.post(self.config.kikoeru_url + "/api/auth/me",
                json={"name": self.config.kikoeru_username, "password": self.config.kikoeru_password}, timeout=(10, 20))
            try:
                if response.status_code == 429 or response.status_code >= 500:
                    raise RetryableDownloadError("Kikoeru 登录服务暂时不可用。")
                result = response.json()
                if response.status_code != 200 or not isinstance(result, dict) or not isinstance(result.get("token"), str):
                    raise DownloadError("Kikoeru 登录失败；请检查下载服务的专用配置。")
                self.token = result["token"]
            finally:
                response.close()
        except requests.RequestException:
            raise RetryableDownloadError("无法连接 NAS 的 Kikoeru。") from None
        except (ValueError, UnicodeError):
            raise DownloadError("Kikoeru 登录响应无效。") from None

    def request(self, path: str):
        with self.lock:
            if not self.config.kikoeru_url:
                raise DownloadError("尚未配置 NAS 的 Kikoeru 地址。")
            if self.config.kikoeru_username and not self.token:
                self.login()
            for attempt in range(2):
                try:
                    response = self.session.get(self.config.kikoeru_url + path,
                        headers={"Authorization": "Bearer " + self.token} if self.token else {}, timeout=(10, 20))
                except requests.RequestException:
                    raise RetryableDownloadError("无法连接 NAS 的 Kikoeru。") from None
                if response.status_code == 401 and attempt == 0 and self.config.kikoeru_username:
                    response.close()
                    self.login()
                    continue
                return response
        raise DownloadError("Kikoeru 验证失败。")

    def contains(self, code: str) -> bool:
        response = self.request("/api/work/" + str(int(code[2:])))
        try:
            if response.status_code == 404:
                return False
            if response.status_code == 500:
                # Number178's getWorkMetadata throws for an absent id. Production
                # masks it as a generic 500, so confirm through its exact-RJ search.
                # A 500 by itself is NEVER interpreted as an absent work.
                return self.contains_via_search(code)
            if response.status_code != 200:
                error_type = RetryableDownloadError if response.status_code == 429 or response.status_code >= 500 else DownloadError
                raise error_type(f"Kikoeru 查重失败（HTTP {response.status_code}），尚未下载。")
            if response.content == b"":
                # Some forks use res.send(undefined) for absent work metadata.
                return False
            try:
                result = response.json()
                if not isinstance(result, dict) or int(result.get("id", -1)) != int(code[2:]):
                    raise DownloadError("Kikoeru 查重返回的作品编号不符。")
                return True
            except (ValueError, TypeError):
                raise DownloadError("Kikoeru 查重返回无效结果。") from None
        finally:
            response.close()

    def contains_via_search(self, code: str) -> bool:
        # Check the returned identity because stock and extended servers accept different RJ lengths.
        if len(code[2:]) > 8:
            raise DownloadError("Kikoeru 当前版本不支持此长度编号的可靠查重。")
        keyword = quote(code, safe="")
        response = self.request("/api/search/" + keyword + "?page=1")
        if response.status_code in (404, 405):
            response.close()
            response = self.request("/api/search?keyword=" + keyword + "&page=1")
        try:
            if response.status_code != 200:
                error_type = RetryableDownloadError if response.status_code == 429 or response.status_code >= 500 else DownloadError
                raise error_type(f"Kikoeru 备用查重失败（HTTP {response.status_code}），尚未下载。")
            try:
                result = response.json()
                works = result.get("works") if isinstance(result, dict) else None
                pagination = result.get("pagination") if isinstance(result, dict) else None
                if not isinstance(works, list) or not isinstance(pagination, dict) or pagination.get("currentPage") != 1:
                    raise ValueError()
                count = pagination.get("totalCount")
                if type(count) is not int or count != len(works) or count not in (0, 1):
                    raise ValueError()
                if count == 0:
                    return False
                item = works[0]
                if not isinstance(item, dict) or int(item.get("id", -1)) != int(code[2:]):
                    raise ValueError()
                return True
            except (ValueError, TypeError):
                raise DownloadError("Kikoeru 备用查重返回无效或不完整结果，尚未下载。") from None
        finally:
            response.close()

    def online(self) -> bool:
        try:
            response = self.request("/api/works?page=1&pageSize=1")
            try:
                return response.status_code == 200 and isinstance(response.json().get("works"), list)
            finally:
                response.close()
        except (DownloadError, ValueError, AttributeError):
            return False

    def scan_and_wait(self, code: str, cancelled) -> bool:
        if self.contains(code):
            return True
        # socketio-jwt-auth uses auth_token (not the REST API's token query key).
        # Number178 uses socket.io 2.x / Engine.IO 3.
        # Polling transports keep credentials inside a bounded, no-redirect HTTP session.
        try:
            import socketio
        except ImportError:
            raise DownloadError("下载服务缺少 Kikoeru 扫描依赖。") from None
        with self.lock:
            self.login()
            connection_url = self.config.kikoeru_url
            if self.token:
                connection_url += "?auth_token=" + quote(self.token, safe="")
            socket_session = NoRedirectSession(self.config.kikoeru_url)
            client = socketio.Client(http_session=socket_session, reconnection=False, logger=False, engineio_logger=False,
                                     request_timeout=15)
        accepted = threading.Event()
        failed = threading.Event()
        client.on("success", lambda *_: accepted.set())
        client.on("SCAN_ERROR", lambda *_: failed.set())
        try:
            mount = urlsplit(self.config.kikoeru_url).path.rstrip("/")
            client.connect(connection_url, transports=["polling"], socketio_path=mount + "/socket.io")
            deadline = time.monotonic() + 10
            while not accepted.is_set() and time.monotonic() < deadline:
                cancelled()
                accepted.wait(0.2)
            if not accepted.is_set():
                raise RetryableDownloadError("等待 Kikoeru 确认扫描权限超时，文件已保存。")
            client.emit("PERFORM_SCAN")
            deadline = time.monotonic() + self.config.scan_timeout
            while time.monotonic() < deadline:
                cancelled()
                if self.contains(code):
                    return True
                if failed.is_set():
                    raise DownloadError("Kikoeru 扫描返回错误；文件已保存，等待重试。")
                for _ in range(10):
                    cancelled()
                    time.sleep(0.5)
            return False
        except DownloadError:
            raise
        except Exception as error:
            from .config import Paused
            if isinstance(error, Paused):
                raise
            raise RetryableDownloadError("Kikoeru 扫描连接失败，文件已保存。") from None
        finally:
            if client.connected:
                try:
                    client.disconnect()
                except Exception:
                    pass
            socket_session.close()
