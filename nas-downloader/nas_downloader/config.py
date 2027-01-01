from __future__ import annotations

import ipaddress
import os
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import unquote, urlsplit

IPV6_ULA = ipaddress.ip_network("fc00::/7")
PRIVATE_HTTP_NETWORKS = tuple(map(ipaddress.ip_network, (
    "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "127.0.0.0/8", "::1/128",
))) + (IPV6_ULA,)

API_HOSTS = frozenset(("api.asmr.one", "api.asmr-100.com", "api.asmr-200.com", "api.asmr-300.com"))
DEFAULT_MEDIA_HOSTS = API_HOSTS | {
    "raw.kiko-play-niptan.one",
    "fast.kiko-play-niptan.one",
    "large.kiko-play-niptan.one",
}


class DownloadError(Exception):
    """Only controlled, credential-free messages may reach the public API."""


class RetryableDownloadError(DownloadError):
    """Transient upstream/transport failure; safely retry after backoff."""


class Paused(Exception):
    pass


def secret(name: str) -> str:
    filename = os.environ.get(name + "_FILE", "")
    if filename:
        try:
            return Path(filename).read_text(encoding="utf-8").strip()
        except OSError:
            raise DownloadError(f"无法读取 {name}_FILE 配置。") from None
    return os.environ.get(name, "").strip()


def secure_directory(value: str | Path, create: bool = True) -> Path:
    p = Path(os.path.abspath(value))
    for component in (p, *p.parents):
        if component.is_symlink():
            raise DownloadError("目录配置不能经过符号链接。")
    if create:
        p.mkdir(parents=True, exist_ok=True, mode=0o700)
    if not p.is_dir():
        raise DownloadError("配置的目录不存在。")
    return p


@dataclass(frozen=True)
class Config:
    library: Path
    staging: Path
    data: Path
    token: str
    proxy_url: str = ""
    allow_direct: bool = False
    kikoeru_url: str = ""
    kikoeru_username: str = ""
    kikoeru_password: str = ""
    asmr_token: str = ""
    api_url: str = "https://api.asmr-200.com"
    media_hosts: frozenset[str] = frozenset(DEFAULT_MEDIA_HOSTS)
    host: str = "0.0.0.0"
    port: int = 8092
    scan_timeout: int = 180
    retry_delay: float = 2
    min_free_bytes: int = 256 * 1024 ** 2
    max_file_bytes: int = 200 * 1024 ** 3
    max_work_bytes: int = 500 * 1024 ** 3
    request_timeout: tuple[int, int] = (15, 45)
    trusted_proxy_ip: str = ""

    def validate(self) -> None:
        if len(self.token) < 32 or any(ord(c) < 33 or ord(c) > 126 for c in self.token):
            raise DownloadError("NAS_DOWNLOAD_TOKEN 至少需要 32 个无空白 ASCII 字符。")
        if self.trusted_proxy_ip:
            try:
                # Trusted proxies are configured independently of service URLs.
                ipaddress.IPv4Address(self.trusted_proxy_ip)
            except ValueError:
                raise DownloadError("NAS_TRUSTED_PROXY_IP 只接受一个直连代理的 IPv4 地址。") from None
        library = secure_directory(self.library)
        staging = secure_directory(self.staging)
        data = secure_directory(self.data)
        if library == staging or library in staging.parents or staging in library.parents:
            raise DownloadError("暂存目录必须位于 Kikoeru 作品目录之外，且不能互相包含。")
        if data == library or library in data.parents:
            raise DownloadError("状态目录必须位于作品目录之外。")
        if library.stat().st_dev != staging.stat().st_dev:
            raise DownloadError("暂存目录和作品目录必须位于同一文件系统，才能原子入库。")
        if self.proxy_url:
            try:
                p = urlsplit(self.proxy_url)
                valid = p.scheme in ("http", "https") and p.hostname and p.port and not p.query and not p.fragment and p.path in ("", "/")
            except ValueError:
                valid = False
            if not valid:
                raise DownloadError("下载代理必须是明确的 HTTP/HTTPS 代理地址和端口。")
        if self.kikoeru_url:
            try:
                k = urlsplit(self.kikoeru_url)
                path = unquote(k.path)
                valid = (k.scheme in ("http", "https") and k.hostname and k.username is None and k.password is None
                         and not k.query and not k.fragment and not any(part in (".", "..") for part in path.split("/"))
                         and "\\" not in path and not any(ord(c) < 32 for c in self.kikoeru_url + path))
            except ValueError:
                valid = False
            if not valid:
                raise DownloadError("KIKOERU_URL 必须是无凭据的服务根地址。")
            if k.scheme == "http":
                try:
                    ip = ipaddress.ip_address(k.hostname)
                except ValueError:
                    raise DownloadError("KIKOERU_URL 使用域名时必须使用 HTTPS。") from None
                if not any(ip in network for network in PRIVATE_HTTP_NETWORKS) or (ip in IPV6_ULA and ip.scope_id):
                    raise DownloadError("公网 KIKOERU_URL 必须使用 HTTPS，HTTP 仅接受局域网、回环或 Tailscale 私网 IP。")
        for hostname in self.media_hosts:
            if not hostname or hostname != hostname.lower() or "/" in hostname or ":" in hostname or "*" in hostname:
                raise DownloadError("媒体白名单只接受完整域名，不接受通配符或 IP 地址。")

    @classmethod
    def from_env(cls) -> Config:
        try:
            library = os.environ["NAS_LIBRARY_ROOT"]
            staging = os.environ["NAS_STAGING_ROOT"]
        except KeyError:
            raise DownloadError("必须配置 NAS_LIBRARY_ROOT 和 NAS_STAGING_ROOT。") from None
        config = cls(
            library=Path(os.path.abspath(library)), staging=Path(os.path.abspath(staging)),
            data=Path(os.path.abspath(os.environ.get("NAS_DATA_DIR", "/data"))),
            token=secret("NAS_DOWNLOAD_TOKEN") or secret("NAS_API_TOKEN"), proxy_url=secret("NAS_DOWNLOAD_PROXY_URL"),
            allow_direct=os.environ.get("NAS_DOWNLOAD_ALLOW_DIRECT", "") == "1",
            trusted_proxy_ip=os.environ.get("NAS_TRUSTED_PROXY_IP", ""),
            kikoeru_url=os.environ.get("KIKOERU_URL", "").rstrip("/"),
            kikoeru_username=os.environ.get("KIKOERU_USERNAME", ""),
            kikoeru_password=secret("KIKOERU_PASSWORD"), asmr_token=secret("ASMR_TOKEN"),
            api_url=os.environ.get("ASMR_API_URL", "https://api.asmr-200.com").rstrip("/"),
            media_hosts=frozenset(DEFAULT_MEDIA_HOSTS | set(filter(None, (v.strip().lower() for v in os.environ.get("ASMR_MEDIA_HOSTS", "").split(","))))),
            host=os.environ.get("HOST", "0.0.0.0"), port=int(os.environ.get("PORT", "8092")),
            scan_timeout=int(os.environ.get("KIKOERU_SCAN_TIMEOUT", "180")),
        )
        config.validate()
        return config
