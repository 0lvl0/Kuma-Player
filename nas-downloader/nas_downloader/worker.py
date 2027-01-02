from __future__ import annotations

import hashlib
import os
import re
import shutil
import socket
import threading
import time
from contextlib import ExitStack, suppress
from pathlib import Path
from urllib.parse import urlsplit, urlunsplit

import requests

from . import __version__
from .config import Config, DownloadError, Paused, RetryableDownloadError, secure_directory
from .manifest import manifest_id, public_preview, select_manifest
from .remote import Kikoeru, Remote
from .safety import SafeTree, flatten_tree, rename_noreplace, source_url, validate_source_identity, validate_track_identity, work_id
from .store import Store, public_job

MAX_SCAN_TIMEOUTS = 3
INVENTORY_WARNINGS = {
    "placeholder": "作品目录里有同名路径，但未找到有效音视频文件。请核对目录后重新检查。",
    "link": "作品目录里的同名路径包含链接，未确认媒体文件。请核对链接或目录后重新检查。",
    "unreadable": "无法完整检查作品目录。请检查目录路径和读取权限后重试。",
}
LEGACY_COVER_FIELDS = ("mainCoverUrl", "samCoverUrl", "thumbnailCoverUrl")
LEGACY_AUXILIARY_FILES = frozenset((".kuma-source/work.json", ".kuma-source/manifest.json", ".kuma-import.json"))


class MediaAddressRejected(DownloadError):
    """An expired signed address may be replaced by the same work's current manifest."""


def part_path(relative_path: str) -> str:
    return "parts/" + hashlib.sha256(relative_path.encode()).hexdigest()


def redacted_metadata(value):
    if isinstance(value, dict):
        return {k: redacted_metadata(v) for k, v in value.items()
                if not any(word in k.lower() for word in ("password", "token", "authorization", "secret", "cookie"))}
    if isinstance(value, list):
        return [redacted_metadata(item) for item in value]
    if isinstance(value, str) and value.startswith(("http://", "https://")):
        try:
            p = urlsplit(value)
            return urlunsplit((p.scheme, p.hostname or "", p.path, "", ""))
        except ValueError:
            return "[已隐藏无效地址]"
    return value


def public_error(error: Exception) -> str:
    if isinstance(error, DownloadError):
        return str(error)
    if isinstance(error, requests.RequestException):
        return "下载连接中断，可重试继续下载。"
    if isinstance(error, OSError):
        if error.errno == 28:
            return "可用空间不足，文件仍保留在暂存目录。"
        if error.errno in (13, 1):
            return "下载服务没有目录读写权限。"
        if error.errno in (40, 20):
            return "目录包含符号链接或异常路径，已停止写入。"
        return "文件操作失败，暂存文件和已有作品均未覆盖。"
    return "任务处理失败；详细内部数据未向客户端暴露。"


class Worker:
    def __init__(self, config: Config, store: Store, remote=None, kikoeru=None):
        self.config = config
        self.store = store
        self.remote = remote or Remote(config)
        self.kikoeru = kikoeru or Kikoeru(config)
        self.sessions = ExitStack()
        if remote is None:
            self.sessions.callback(self.remote.session.close)
        if kikoeru is None:
            self.sessions.callback(self.kikoeru.session.close)
        # HTTP previews use independent production sessions, never the downloading
        # worker's requests.Session. Injected test adapters remain local fixtures.
        self.remote_factory = (lambda: Remote(config)) if remote is None else (lambda: remote)
        self.kikoeru_factory = (lambda: Kikoeru(config)) if kikoeru is None else (lambda: kikoeru)
        self.stop = threading.Event()
        self.wake = threading.Event()
        self.thread: threading.Thread | None = None
        self.monitor: threading.Thread | None = None
        self.status_lock = threading.Lock()
        self.status = {"version": __version__, "proxyConfigured": bool(config.proxy_url), "proxyOnline": False,
                       "sourceOnline": False, "kikoeruOnline": False, "libraryWritable": False,
                       "freeBytes": 0, "message": "正在后台检测代理、来源与 Kikoeru 连接。"}

    def start(self):
        self.thread = threading.Thread(target=self.run, name="nas-download-worker", daemon=True)
        self.monitor = threading.Thread(target=self.monitor_status, name="nas-download-status", daemon=True)
        self.thread.start()
        self.monitor.start()

    def close(self):
        self.stop.set()
        self.wake.set()
        if self.thread:
            self.thread.join(timeout=50)
        else:
            self.sessions.close()
        if self.monitor:
            self.monitor.join(timeout=2)

    def snapshot(self) -> dict:
        with self.status_lock:
            return dict(self.status)

    def inventory(self, code: str) -> dict:
        code = work_id(code)
        job = self.store.find_work(code)
        result = {"workId": code, "state": "unknown", "inLibrary": None, "indexed": None,
                  "destination": None, "job": public_job(job) if job else None, "message": None}
        messages = []
        try:
            result["destination"] = self.existing_directory(code)
            if result["destination"] is None:
                result["inLibrary"] = False
            else:
                status = self.media_status(result["destination"])
                result["mediaStatus"] = status
                if status == "present":
                    result["inLibrary"] = True
                else:
                    messages.append(INVENTORY_WARNINGS[status])
        except (OSError, DownloadError):
            result["mediaStatus"] = "unreadable"
            messages.append(INVENTORY_WARNINGS["unreadable"])
        reader = self.kikoeru_factory()
        try:
            result["indexed"] = reader.contains(code)
        except Exception:
            # A failed lookup must not become a false "missing" result or expose
            # upstream URLs, credentials or raw exceptions in a public response.
            messages.append("无法确认 Kikoeru 是否收录该作品。")
        finally:
            if reader is not self.kikoeru:
                reader.session.close()
        if result["inLibrary"] is True or result["indexed"] is True:
            result["state"] = "exists"
        elif result["inLibrary"] is False and result["indexed"] is False:
            result["state"] = "missing"
        result["message"] = " ".join(messages) or None
        return result

    def preview(self, code: str, source: str) -> dict:
        return public_preview(self.read_manifest(code, source, independent=True))

    def prepare_submission(self, code: str, source: str, expected_id: str, selected_paths: list[str]) -> dict:
        manifest = self.read_manifest(code, source, independent=True)
        return self.prepared_patch(manifest, expected_id, selected_paths)

    def monitor_status(self):
        # This independent probe never blocks GET /api/status or shares requests.Session.
        with ExitStack() as sessions:
            remote = Remote(self.config)
            sessions.callback(remote.session.close)
            kikoeru = Kikoeru(self.config)
            sessions.callback(kikoeru.session.close)
            self.probe_loop(remote, kikoeru)

    def probe_loop(self, remote: Remote, kikoeru: Kikoeru):
        while not self.stop.is_set():
            result = {"version": __version__, "proxyConfigured": bool(self.config.proxy_url), "proxyOnline": False,
                      "sourceOnline": False, "kikoeruOnline": False, "libraryWritable": False, "freeBytes": 0, "message": None}
            if self.config.proxy_url:
                try:
                    p = urlsplit(self.config.proxy_url)
                    with socket.create_connection((p.hostname, p.port), timeout=3):
                        result["proxyOnline"] = True
                except (OSError, ValueError):
                    pass
            if self.config.proxy_url or self.config.allow_direct:
                result["sourceOnline"] = remote.source_online()
                if self.config.proxy_url and result["sourceOnline"]:
                    result["proxyOnline"] = True
            result["kikoeruOnline"] = kikoeru.online()
            try:
                secure_directory(self.config.library, False)
                result["libraryWritable"] = os.access(self.config.library, os.W_OK | os.X_OK)
                result["freeBytes"] = shutil.disk_usage(self.config.library).free
            except (OSError, DownloadError):
                pass
            if not result["proxyConfigured"] and not self.config.allow_direct:
                result["message"] = "尚未配置专用下载代理；任务不会直连外网。"
            elif not result["sourceOnline"]:
                result["message"] = "通过配置的网络连接 ASMR.ONE API 失败。"
            elif not result["kikoeruOnline"]:
                result["message"] = "无法读取 Kikoeru；暂不能查重或确认入库。"
            elif not result["libraryWritable"]:
                result["message"] = "作品目录不可写。"
            with self.status_lock:
                self.status = result
            self.stop.wait(30)

    def cancel_check(self, job_id: str):
        if self.stop.is_set() or self.store.pause_requested(job_id):
            raise Paused()

    def update(self, job_id: str, **patch):
        with self.store.lock:
            self.cancel_check(job_id)
            return self.store.update(job_id, **patch)

    def run(self):
        with self.sessions:
            while not self.stop.is_set():
                job = self.store.take()
                if not job:
                    self.wake.wait(1)
                    self.wake.clear()
                    continue
                self.process(job["id"])

    def process(self, job_id: str):
        try:
            self.process_job(job_id)
        except Paused:
            with self.store.lock:
                job = self.store.get(job_id)
                # User pauses persist. Shutdown interruptions resume automatically after restart.
                self.store.update(job_id, state="paused" if job["pauseRequested"] else "scan_pending" if job["committed"] else "queued", currentFile=None)
        except Exception as error:
            with self.store.lock:
                job = self.store.get(job_id)
                if job["pauseRequested"]:
                    self.store.update(job_id, state="paused", currentFile=None)
                else:
                    temporary = isinstance(error, (RetryableDownloadError, requests.ConnectionError, requests.Timeout, requests.exceptions.ChunkedEncodingError))
                    message = public_error(error)
                    if temporary:
                        message = message.rstrip("。") + "，将在 5 分钟后自动重试。"
                    elif job["committed"]:
                        message = message.rstrip("。") + "，请检查后手动重试。"
                    # Transfers are serial. Count only an unfinished active file,
                    # never later entries or failures during preparation/publication.
                    failed_file = job["state"] == "downloading" and any(
                        item["path"] == job["currentFile"] and not item["done"] for item in job["files"])
                    self.store.update(job_id, state="scan_pending" if job["committed"] else "failed",
                                      failedFiles=int(failed_file),
                                      error=message, currentFile=None, nextAttempt=time.time() + 300, autoRetry=temporary,
                                      scanRequiresAction=job["committed"] and not temporary, scanTimeouts=0)

    def recover_commit(self, job: dict) -> bool:
        final = self.config.library / job["workId"]
        if not final.exists() or final.is_symlink():
            return False
        with SafeTree(final) as tree:
            actual = self.directory_identity(tree)
            identity = job.get("publicationIdentity")
            if identity is not None:
                if identity != actual:
                    raise DownloadError("已发布目录的身份与任务记录不符，未修改或覆盖。")
            elif job.get("layoutVersion", 1) < 2:
                try:
                    marker = tree.read_json(".kuma-import.json")
                except (OSError, ValueError, DownloadError):
                    return False
                if not isinstance(marker, dict) or marker.get("jobId") != job["id"] or marker.get("workId") != job["workId"]:
                    return False
            else:
                return False
            self.verify_payload(job, tree, legacy=job.get("layoutVersion", 1) < 2)
        self.update(job["id"], committed=True, destination=job["workId"], publicationIdentity=actual)
        if job.get("layoutVersion", 1) >= 2:
            self.remove_empty_staging(job["id"])
        return True

    def remove_empty_staging(self, job_id: str):
        # Never recurse, traverse a link, or remove files from another layout.
        if not re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", job_id):
            return
        with suppress(OSError), SafeTree(self.config.staging) as staging:
            with staging.parent(job_id + "/parts") as (parent, name):
                with suppress(FileNotFoundError):
                    os.rmdir(name, dir_fd=parent)
            os.rmdir(job_id, dir_fd=staging.fd)

    @staticmethod
    def directory_identity(tree: SafeTree) -> dict:
        info = os.fstat(tree.fd)
        return {"device": info.st_dev, "inode": info.st_ino}

    @staticmethod
    def expected_directories(job: dict) -> set[str]:
        directories = set(job.get("directories", []))
        for item in job.get("files") or []:
            parts = item["path"].split("/")
            directories.update("/".join(parts[:index]) for index in range(1, len(parts)))
        return directories

    def verify_payload(self, job: dict, tree: SafeTree, *, legacy: bool = False, extra_files: set[str] | None = None):
        files = job.get("files")
        if not isinstance(files, list) or not files:
            raise DownloadError("任务缺少持久化文件清单，无法确认入库完整性。")
        expected_files = {item["path"] for item in files}
        expected_directories = self.expected_directories(job)
        actual_files, actual_directories = tree.inventory()
        if legacy or extra_files:
            # Compatibility only: never delete artifacts from an already published legacy job.
            extras = (LEGACY_AUXILIARY_FILES if legacy else set()) | (extra_files or set())
            allowed_files = expected_files | extras
            allowed_directories = expected_directories | ({".kuma-source"} if legacy else set())
            for relative in extras:
                parts = relative.split("/")
                allowed_directories.update("/".join(parts[:index]) for index in range(1, len(parts)))
            matching_tree = expected_files <= actual_files <= allowed_files and expected_directories <= actual_directories <= allowed_directories
        else:
            matching_tree = expected_files == actual_files and expected_directories == actual_directories
        if not matching_tree or len(expected_files) != len(files):
            raise DownloadError("作品实际文件或目录与原始清单不一致，已停止入库确认。")
        for item in files:
            self.cancel_check(job["id"])
            if not item.get("done") or type(item.get("size")) is not int or item["size"] < 0 or not isinstance(item.get("sha256"), str) or not re.fullmatch(r"[0-9a-f]{64}", item["sha256"]):
                raise DownloadError("任务文件清单尚未完成校验，无法确认入库完整性。")
            if tree.size(item["path"]) != item["size"] or tree.sha256(item["path"]) != item["sha256"]:
                raise DownloadError("作品文件完整性核验失败，未修改已有文件。")

    def existing_directory(self, code: str) -> str | None:
        secure_directory(self.config.library, False)
        number = int(code[2:])
        pattern = re.compile(r"(?<![A-Za-z0-9])RJ([0-9]{1,10})(?![0-9])", re.IGNORECASE)
        count = 0
        def matches(name):
            return any(int(match.group(1)) == number for match in pattern.finditer(name))

        def cannot_read(error):
            raise error
        for root, directories, files in os.walk(self.config.library, followlinks=False, onerror=cannot_read):
            # Apply the same exclusions as the media check before matching a work
            # or descending into a trash folder or NAS metadata cache.
            directories[:] = [name for name in directories if not name.startswith(".") and name != "@eaDir"]
            for name in directories:
                count += 1
                if count > 200_000:
                    raise DownloadError("作品目录过多，无法可靠完成目录查重。")
                if matches(name):
                    return str((Path(root) / name).relative_to(self.config.library))
            # os.walk puts broken links and links to files in 'files'. These
            # still occupy a path, as does a regular file at the publish target.
            for name in files:
                if name.startswith(".") or "rj" not in name.lower() or not matches(name):
                    continue
                path = Path(root) / name
                if (name == code and path.parent == self.config.library) or path.is_symlink():
                    return str(path.relative_to(self.config.library))
        return None

    def media_status(self, destination: str) -> str:
        if os.name != "posix":
            return "unreadable"  # No directory descriptors with O_NOFOLLOW.
        try:
            with SafeTree(self.config.library) as library:
                return library.media_status(destination)
        except (OSError, DownloadError):
            return "unreadable"

    def process_job(self, job_id: str):
        self.cancel_check(job_id)
        job = self.store.get(job_id)
        secure_directory(self.config.library, False)
        secure_directory(self.config.staging, False)
        if not job["committed"] and self.recover_commit(job):
            job = self.store.get(job_id)
        if job["committed"]:
            self.finish_scan(job)
            return
        if not self.config.proxy_url and not self.config.allow_direct:
            raise DownloadError("未配置专用下载代理，已禁止直连下载。")
        if self.kikoeru.contains(job["workId"]):
            self.update(job_id, state="exists", error=None)
            return
        existing = self.existing_directory(job["workId"])
        if existing:
            status = self.media_status(existing)
            if status != "present":
                raise DownloadError(INVENTORY_WARNINGS[status])
            self.update(job_id, state="exists", destination=existing, error=None)
            return
        if job["files"] is None:
            job = self.prepare(job)
        elif job.get("layoutVersion", 1) < 2:
            job = self.migrate_legacy_staging(job)
        remaining = self.remaining_bytes(job)
        if remaining + self.config.min_free_bytes > shutil.disk_usage(self.config.staging).free:
            raise DownloadError("剩余空间不足以完整保存此作品。")
        job_root = secure_directory(self.config.staging / job_id)
        payload = secure_directory(job_root / "payload")
        self.update(job_id, state="downloading", currentFile=None)
        with SafeTree(job_root) as tree:
            for relative in job.get("directories", []):
                # parent() creates every directory component; sentinel itself is never created.
                with tree.parent("payload/" + relative + "/.sentinel", True):
                    pass
            files = job["files"]
            for index, item in enumerate(files):
                self.cancel_check(job_id)
                target = "payload/" + item["path"]
                if item["done"]:
                    if tree.exists(target) and tree.size(target) == item["size"] and tree.sha256(target) == item["sha256"]:
                        continue
                    item.update(done=False, sha256=None, validator=None, partialBytes=0)
                    self.progress(job_id, files)
                self.update(job_id, currentFile=item["path"])
                error = None
                refreshed = False
                for attempt in range(3):
                    self.cancel_check(job_id)
                    try:
                        self.download_file(job_id, files, index, tree)
                        error = None
                        break
                    except Paused:
                        raise
                    except (DownloadError, requests.RequestException, OSError) as caught:
                        error = caught
                        if attempt < 2:
                            if isinstance(caught, MediaAddressRejected) and not refreshed:
                                self.cancel_check(job_id)
                                self.refresh_media_addresses(job)
                                refreshed = True
                            until = time.monotonic() + self.config.retry_delay * 2 ** attempt
                            while time.monotonic() < until:
                                self.cancel_check(job_id)
                                self.stop.wait(min(0.2, max(0, until - time.monotonic())))
                if error:
                    raise error
                self.progress(job_id, files)
            self.update(job_id, state="verifying", currentFile=None)
        with SafeTree(payload) as tree:
            current = {**job, "files": files}
            cleanup = set(job.get("legacyCleanup", []))
            # Verify every original file first. Only then remove proven old tool
            # artifacts from this task's staging, followed by an exact-tree check.
            self.verify_payload(current, tree, extra_files=cleanup)
            if cleanup:
                self.cleanup_legacy_payload(current, tree)
                actual_files, actual_directories = tree.inventory()
                if actual_files != {item["path"] for item in files} or actual_directories != self.expected_directories(current):
                    raise DownloadError("旧任务清理后仍有非原始文件，未发布作品。")
        self.publish_permissions(payload)
        # There is one publisher. The queue lock cannot serialize external NAS
        # imports, and a walk of up to 200,000 entries must not block controls.
        self.cancel_check(job_id)
        existing = self.existing_directory(job["workId"])
        with self.store.lock:
            self.cancel_check(job_id)
            if existing:
                raise DownloadError("下载期间作品库已出现同编号目录，未覆盖，暂存文件已保留。")
            with SafeTree(payload) as tree:
                identity = self.directory_identity(tree)
                os.fsync(tree.fd)
            # This FULL-synchronous SQLite commit precedes rename. No marker is added
            # to the user's work directory, including across the rename/DB crash gap.
            self.store.update(job_id, publicationIdentity=identity, files=files, layoutVersion=2, legacyCleanup=[])
            rename_noreplace(payload, self.config.library / job["workId"])
            job = self.store.update(job_id, committed=True, destination=job["workId"], state="scan_pending", currentFile=None)
        self.finish_scan(job)

    def prepare(self, job: dict, *, persist: bool = True) -> dict:
        manifest = self.read_manifest(job["workId"], job["sourceUrl"])
        patch = self.prepared_patch(manifest, job.get("manifestId"), job.get("selectedPaths"))
        return self.update(job["id"], **patch) if persist else {**job, **patch}

    def refresh_media_addresses(self, job: dict):
        # prepare checks the original preview id and selection. Legacy full-tree
        # jobs have no preview id, so verify their persisted scope and digests too.
        fresh = self.prepare(job, persist=False)
        replacements = {item["path"]: item for item in fresh["files"]}
        files = job["files"]
        changed = "来源文件清单已变化，未更改下载范围或覆盖暂存内容。"
        if (set(job.get("directories", [])) != set(fresh["directories"])
                or {item["path"] for item in files} != replacements.keys()):
            raise DownloadError(changed)
        for item in files:
            new = replacements[item["path"]]
            if (tuple(new.get("digest") or ()) != tuple(item.get("digest") or ())
                    or (new["size"] is not None and new["size"] != item["size"])):
                raise DownloadError(changed)
        for item in files:
            address = replacements[item["path"]]["url"]
            if not item["done"] and item["url"] != address:
                item["url"] = address
                if not item.get("digest"):
                    # An ETag alone cannot bind a partial file to a different URL.
                    # download_file drops unverified parts before its next request.
                    item.update(validator=None, partialBytes=0)
                    item.pop("partialSha256", None)
        self.progress(job["id"], files)

    def read_manifest(self, code: str, source: str, *, independent: bool = False) -> dict:
        code, source = work_id(code), source_url(source)
        number = str(int(code[2:]))
        reader = self.remote_factory() if independent else self.remote
        try:
            metadata = reader.json(source + "/api/work/" + number)
            if not isinstance(metadata, dict) or str(metadata.get("id")) != number:
                raise DownloadError("ASMR.ONE 返回的作品编号与任务不一致。")
            validate_source_identity(metadata, code)
            nodes = reader.json(source + "/api/tracks/" + number + "?v=2")
        finally:
            if reader is not self.remote:
                reader.session.close()
        validate_track_identity(nodes, code)
        files = flatten_tree(nodes, self.config.media_hosts)
        directories = []
        def folders(children, prefix=""):
            for node in children:
                if node.get("type") == "folder":
                    relative = prefix + node["title"]
                    directories.append(relative)
                    folders(node["children"], relative + "/")
        folders(nodes)
        if sum(item["size"] or 0 for item in files) > 9_007_199_254_740_991:
            raise DownloadError("文件清单声明的大小超出可表示范围。")
        title = metadata.get("title")
        title = title[:500] if isinstance(title, str) else code
        return {"workId": code, "sourceUrl": source, "title": title,
                "manifestId": manifest_id(code, source, files, directories),
                "files": files, "directories": directories, "metadata": redacted_metadata(metadata)}

    def prepared_patch(self, manifest: dict, expected_id=None, selected_paths=None) -> dict:
        files, directories = select_manifest(manifest, expected_id, selected_paths)
        known_size = sum(item["size"] or 0 for item in files)
        if known_size > self.config.max_work_bytes or any((item["size"] or 0) > self.config.max_file_bytes for item in files):
            raise DownloadError("作品大小超过下载服务的容量保护上限。")
        return dict(title=manifest["title"], files=files, metadata=manifest["metadata"], directories=directories,
                    totalFiles=len(files), totalBytes=known_size, completedFiles=0, downloadedBytes=0,
                    layoutVersion=2, publicationIdentity=None)

    def migrate_legacy_staging(self, job: dict) -> dict:
        """Migrate only this unpublished task's staging, never an existing library."""
        fresh = self.prepare(job, persist=False)
        original_paths = {item["path"] for item in fresh["files"]}
        metadata = job.get("metadata") or {}
        cover_urls = {".kuma-source/" + key + ".jpg": metadata[key] for key in LEGACY_COVER_FIELDS if metadata.get(key)}
        if not cover_urls:
            cover_urls[".kuma-source/mainCoverUrl.jpg"] = job["sourceUrl"] + "/api/cover/" + str(int(job["workId"][2:])) + "?type=main"
        derived = {item["path"] for item in job["files"] if item["path"] in cover_urls and item.get("url") == cover_urls[item["path"]]}
        previous_originals = {item["path"] for item in job["files"]} - derived
        if not previous_originals <= original_paths:
            raise DownloadError("旧任务的原始文件树已发生变化；已保留全部暂存文件，请管理员核对。")
        previous = {item["path"]: item for item in job["files"]}
        for item in fresh["files"]:
            old = previous.get(item["path"])
            if not old or tuple(old.get("digest") or ()) != tuple(item["digest"] or ()):
                continue
            if item["size"] is not None and item["size"] != old.get("size"):
                continue
            # A new signed URL need not invalidate a completed, checksummed
            # original. The normal done-file check still verifies it on disk.
            if old.get("url") != item["url"] and not (item["digest"] and old.get("done") and old.get("sha256")):
                continue
            for field in ("size", "sha256", "done", "validator", "partialBytes"):
                item[field] = old.get(field, item[field])
        removable = derived | LEGACY_AUXILIARY_FILES | {name + ".tmp" for name in LEGACY_AUXILIARY_FILES}
        files = fresh["files"]
        return self.update(job["id"], title=fresh["title"], files=files, metadata=fresh["metadata"], directories=fresh["directories"],
                           totalFiles=len(files), completedFiles=sum(bool(item["done"]) for item in files),
                           totalBytes=sum(item["size"] or 0 for item in files),
                           downloadedBytes=sum(item["size"] if item["done"] else item.get("partialBytes", 0) for item in files),
                           layoutVersion=2, publicationIdentity=None,
                           legacyCleanup=sorted(removable - original_paths - self.expected_directories(fresh)))

    def cleanup_legacy_payload(self, job: dict, tree: SafeTree):
        original_paths = {item["path"] for item in job["files"]}
        original_directories = self.expected_directories(job)
        for relative in job.get("legacyCleanup", []):
            self.cancel_check(job["id"])
            if relative in original_paths or relative in original_directories:
                continue
            if tree.exists(relative):
                # Never recurse into or follow an unexpected artifact path.
                with tree.open(relative, os.O_RDONLY):
                    pass
                tree.unlink(relative)
        if ".kuma-source" not in original_directories and ".kuma-source" not in original_paths:
            tree.rmdir_empty(".kuma-source")

    def progress(self, job_id, files):
        # A pause can arrive after the file moved into the payload. Save the
        # completed work without touching queue state, then honor the pause.
        self.store.update(job_id, files=files, totalBytes=sum(item["size"] or 0 for item in files),
                          completedFiles=sum(bool(item["done"]) for item in files),
                          downloadedBytes=sum(item["size"] if item["done"] else item.get("partialBytes", 0) for item in files))
        self.cancel_check(job_id)

    def remaining_bytes(self, job: dict) -> int:
        files = job["files"]
        # Downloads are serial. Pausing or a failed connectivity check can
        # clear the display name before we get a chance to verify the file.
        current = job.get("currentFile")
        pending = [item for item in files if not item["done"]]
        if not pending:
            return 0
        active = next((item for item in pending if item["path"] == current), pending[0])
        remaining = 0
        for item in pending:
            occupied = item.get("partialBytes", 0)
            # A legacy upgrade can invalidate earlier URLs, moving a staged
            # original behind the first pending file in the new manifest.
            if item is active or ("legacyCleanup" in job and item.get("digest")):
                self.cancel_check(job["id"])
                occupied = self.recover_staged_file(job, item)
            if not item["done"] and item["size"] is not None:
                remaining += item["size"] - occupied
        # Even an oversized part is removed before saving the next file.
        return max(0, remaining)

    def recover_staged_file(self, job: dict, item: dict) -> int:
        # A crash can fall on either side of the move into payload, before
        # progress() records completion. A verified file needs no extra space.
        part = part_path(item["path"])
        try:
            with SafeTree(self.config.staging / job["id"]) as tree:
                source = part if tree.exists(part) else "payload/" + item["path"]
                if source != part and not item.get("digest"):
                    return 0
                size = tree.size(source)
                # The part's space can be reused or freed. This never changes
                # the saved proof or offset used by download_file for a resume.
                occupied = size if source == part else 0
                if not item.get("digest") or (item["size"] is not None and size != item["size"]):
                    return occupied
                self.check_capacity(job["files"], item, size)
                if not self.finish_transfer(job["id"], tree, source, item, size):
                    return occupied
        except FileNotFoundError:
            # Missing staging is handled by the regular download path.
            return 0
        self.progress(job["id"], job["files"])
        return 0

    def check_capacity(self, files: list[dict], item: dict, expected: int | None) -> int:
        if expected is not None and expected > self.config.max_file_bytes:
            raise DownloadError("文件超过下载服务容量保护上限。")
        # The manifest may omit sizes. Reserve the other selected files
        # before accepting this response or writing a lengthless stream.
        budget = self.config.max_work_bytes - sum(
            other["size"] or other.get("partialBytes", 0) for other in files if other is not item)
        if (expected or 0) > budget:
            raise DownloadError("作品实际大小超过下载服务容量保护上限。")
        return budget

    def finish_transfer(self, job_id: str, tree: SafeTree, source: str, item: dict, size: int, received=None) -> bool:
        if item.get("digest"):
            algorithm, expected = item["digest"]
            sha = hashlib.sha256()
            check = sha if algorithm == "sha256" else hashlib.new(algorithm)
            with tree.open(source, os.O_RDONLY) as f:
                while chunk := f.read(1024 * 1024):
                    self.cancel_check(job_id)
                    sha.update(chunk)
                    if check is not sha:
                        check.update(chunk)
            if check.hexdigest() != expected:
                return False
            sha256 = sha.hexdigest()
        else:
            sha256 = tree.sha256(source)
            if received is None or sha256 != received.hexdigest():
                return False
        target = "payload/" + item["path"]
        if source != target:
            tree.move(source, target)
        item.pop("partialSha256", None)
        item.update(size=size, sha256=sha256, done=True, partialBytes=size)
        return True

    def download_file(self, job_id: str, files: list[dict], index: int, tree: SafeTree):
        item = files[index]
        part = part_path(item["path"])
        received = None if item.get("digest") else hashlib.sha256()

        def discard_partial():
            # The next request may itself fail before it can save a new offset.
            tree.unlink(part)
            item.pop("partialSha256", None)
            item.update(validator=None, partialBytes=0)
            self.progress(job_id, files)

        def finish_part(actual_size):
            if self.finish_transfer(job_id, tree, part, item, actual_size, received):
                return
            discard_partial()
            if item.get("digest"):
                raise DownloadError("文件校验值不匹配，将重新下载该文件。")
            raise DownloadError("暂存文件与接收内容不一致，将重新下载该文件。")

        offset = tree.size(part) if tree.exists(part) else 0
        if item["size"] is not None and offset > item["size"]:
            discard_partial()
            offset = 0
        if offset and received is not None:
            # If-Range checks the remote version. Without a source digest,
            # verify our local prefix separately before resuming.
            proof = item.get("partialSha256")
            verified = False
            if item.get("validator") and proof and offset == item.get("partialBytes"):
                with tree.open(part, os.O_RDONLY) as source:
                    while chunk := source.read(1024 * 1024):
                        self.cancel_check(job_id)
                        received.update(chunk)
                verified = received.hexdigest() == proof
            if not verified:
                discard_partial()
                received = hashlib.sha256()
                offset = 0
        # Staging may have changed while paused. Persist the same offset we
        # will request even if the source never sends a successful response.
        if offset != item.get("partialBytes", 0):
            item["partialBytes"] = offset
            if not offset:
                item["validator"] = None
                item.pop("partialSha256", None)
            self.progress(job_id, files)
        # A pause or crash during verification can leave a complete part.
        # Only an independent manifest digest can confirm its contents offline.
        if offset and offset == item["size"] and item.get("digest"):
            self.check_capacity(files, item, offset)
            finish_part(offset)
            return
        headers = {}
        if offset:
            headers["Range"] = f"bytes={offset}-"
            if item.get("validator"):
                headers["If-Range"] = item["validator"]
        response = self.remote.get(item["url"], headers=headers)
        saved_offset = None
        try:
            if response.status_code not in (200, 206):
                if response.status_code in (401, 403, 404, 410):
                    raise MediaAddressRejected(f"文件下载失败（HTTP {response.status_code}）。")
                if response.status_code == 416:
                    discard_partial()
                error_type = RetryableDownloadError if response.status_code == 429 or response.status_code >= 500 else DownloadError
                raise error_type(f"文件下载失败（HTTP {response.status_code}）。")
            encoding = response.headers.get("Content-Encoding", "identity").lower()
            if encoding not in ("", "identity"):
                raise DownloadError("上游返回压缩传输，无法可靠核验原始文件长度。")
            length = response.headers.get("Content-Length")
            if length is not None:
                if not re.fullmatch(r"\d+", length):
                    raise DownloadError("上游文件长度响应无效。")
                length = int(length)
            replace_partial = response.status_code == 200 and offset > 0
            if response.status_code == 200:
                offset = 0
                total = length
            else:
                match = re.fullmatch(r"bytes (\d+)-(\d+)/(\d+)", response.headers.get("Content-Range", ""))
                if not match or int(match[1]) != offset or int(match[2]) != int(match[3]) - 1 or (length is not None and length != int(match[2]) - offset + 1):
                    raise DownloadError("上游断点响应范围无效；未追加不可靠数据。")
                total = int(match[3])
            if item["size"] is not None and total is not None and item["size"] != total:
                raise DownloadError("文件实际长度与作品清单不一致。")
            expected = item["size"] if item["size"] is not None else total
            if expected is None and item.get("digest") is None:
                raise DownloadError("文件没有可靠长度或校验值，无法确认完整下载。")
            budget = self.check_capacity(files, item, expected)
            etag = response.headers.get("ETag")
            validator = etag if etag and not etag.startswith("W/") else response.headers.get("Last-Modified")
            if validator and (len(validator) > 500 or any(ord(c) < 32 for c in validator)):
                validator = None
            if offset and item.get("validator") and validator != item["validator"]:
                discard_partial()
                raise DownloadError("断点续传时文件版本发生变化，将重新下载该文件。")
            flags = os.O_RDWR | os.O_CREAT
            with tree.open(part, flags, True) as output:
                output.truncate(offset)
                if replace_partial:
                    # A full response to If-Range replaces the old version. Never
                    # persist its new validator while the old prefix is still on disk.
                    os.fsync(output.fileno())
                    if received is not None:
                        received = hashlib.sha256()
                if not offset:
                    item.pop("partialSha256", None)
                output.seek(offset)
                item.update(validator=validator, size=expected, partialBytes=offset)
                self.progress(job_id, files)
                saved_offset = offset
                last_saved = time.monotonic()
                for chunk in response.iter_content(1024 * 1024):
                    self.cancel_check(job_id)
                    if not chunk:
                        continue
                    current = output.tell()
                    if current + len(chunk) > self.config.max_file_bytes or (expected is not None and current + len(chunk) > expected):
                        raise DownloadError("上游文件超过声明的长度，已停止。")
                    if current + len(chunk) > budget:
                        raise DownloadError("作品实际大小超过下载服务容量保护上限。")
                    if shutil.disk_usage(self.config.staging).free < len(chunk) + self.config.min_free_bytes:
                        raise DownloadError("可用空间不足，已暂停写入。")
                    output.write(chunk)
                    if received is not None:
                        received.update(chunk)
                    item["partialBytes"] = output.tell()
                    if time.monotonic() - last_saved >= 0.5:
                        output.flush()
                        with self.store.lock:
                            self.cancel_check(job_id)
                            self.store.checkpoint_transfer(job_id, index, item["partialBytes"])
                        saved_offset = item["partialBytes"]
                        last_saved = time.monotonic()
                output.flush()
                os.fsync(output.fileno())
                actual_size = output.tell()
            if expected is not None and actual_size != expected:
                raise DownloadError("文件传输未完成；已保留断点。")
            finish_part(actual_size)
        except (Paused, requests.RequestException, DownloadError):
            # Closing the output flushed any bytes written since the last
            # checkpoint, including a prefix saved before a capacity limit.
            if saved_offset is not None and received is not None and item.get("validator") and item["partialBytes"]:
                # A single snapshot per interruption keeps chunk checkpoints cheap.
                item["partialSha256"] = received.hexdigest()
                self.progress(job_id, files)
            elif saved_offset is not None and item["partialBytes"] > saved_offset:
                self.store.checkpoint_transfer(job_id, index, item["partialBytes"])
            raise
        finally:
            response.close()

    def publish_permissions(self, payload: Path):
        # Kikoeru may use a different uid. Keep private queue/staging 0700, publish read-only data.
        with SafeTree(payload) as tree:
            tree.inventory(publish_permissions=True)

    def finish_scan(self, job: dict):
        if not self.recover_commit(job):
            raise DownloadError("已提交目录丢失或无法确认归属，未再次下载或覆盖。")
        self.update(job["id"], state="scan_pending", currentFile=None, scanRequiresAction=False)
        completed = self.kikoeru.scan_and_wait(job["workId"], lambda: self.cancel_check(job["id"]))
        if completed:
            self.update(job["id"], state="completed", error=None, scanTimeouts=0, nextAttempt=0, autoRetry=False)
        else:
            # Only a completed wait without an indexed work counts. Older
            # persisted jobs have no counter. Do not republish on manual retry.
            timeouts = job.get("scanTimeouts", 0) + 1
            manual = timeouts >= MAX_SCAN_TIMEOUTS
            message = (f"文件已完整保存。Kikoeru 连续 {timeouts} 次未确认入库，请检查音轨和挂载路径后手动重试。"
                       if manual else "文件已完整保存。Kikoeru 尚未确认入库，5 分钟后自动重试扫描。")
            self.update(job["id"], state="scan_pending", error=message, scanTimeouts=timeouts,
                        scanRequiresAction=manual, nextAttempt=0 if manual else time.time() + 300, autoRetry=False)
