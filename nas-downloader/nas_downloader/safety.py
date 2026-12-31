from __future__ import annotations

import ctypes
import errno
import hashlib
import ipaddress
import json
import os
import re
import stat
import sys
import unicodedata
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import urlsplit

from .config import API_HOSTS, DownloadError

MAX_MANIFEST_ENTRIES = 50_000
MEDIA_EXTENSIONS = frozenset({".wav", ".mp3", ".flac", ".m4a", ".ogg", ".mp4", ".webm", ".mkv"})


class ManifestLimitError(DownloadError):
    """Too many files and folders in a single upstream manifest."""


def check_tree_limits(visited: int, depth: int):
    if visited > MAX_MANIFEST_ENTRIES:
        raise ManifestLimitError(f"文件清单最多支持 {MAX_MANIFEST_ENTRIES} 个文件和目录。")
    if depth > 32:
        raise DownloadError("文件树超过安全深度限制。")


def work_id(value: str) -> str:
    if not isinstance(value, str) or not re.fullmatch(r"RJ[0-9]{1,8}", value.strip(), re.IGNORECASE):
        raise DownloadError("作品编号必须为 RJ 加 1–8 位数字。")
    number = int(value.strip()[2:])
    if number <= 0:
        raise DownloadError("作品编号无效。")
    return "RJ" + str(number).zfill(6 if number < 1_000_000 else 8)


def source_url(value: str) -> str:
    try:
        p = urlsplit(value)
        if p.scheme != "https" or p.hostname not in API_HOSTS or p.port or p.username or p.password or p.path not in ("", "/") or p.query or p.fragment:
            raise ValueError()
    except (ValueError, TypeError, AttributeError):
        raise DownloadError("来源必须是已知 ASMR.ONE 官方 API 节点。") from None
    return "https://" + p.hostname


def media_url(value: str, hosts: frozenset[str]) -> str:
    try:
        if not isinstance(value, str) or len(value) > 16_384 or any(ord(c) < 32 or c in "\\\r\n" for c in value):
            raise ValueError()
        p = urlsplit(value)
        if p.scheme != "https" or p.hostname not in hosts or p.port or p.username or p.password or p.fragment:
            raise ValueError()
        try:
            ipaddress.ip_address(p.hostname)
        except ValueError:
            pass
        else:
            raise ValueError()
    except (ValueError, TypeError, AttributeError):
        raise DownloadError("文件地址不在 HTTPS 媒体域名白名单内；未发出请求。") from None
    return value


def path_component(value: str) -> str:
    if not isinstance(value, str) or not value or value in (".", "..") or any(ord(c) < 32 or ord(c) == 127 or c in "/\\\x00" for c in value):
        raise DownloadError("文件树包含不安全的文件名。")
    if len(value.encode("utf-8")) > 240:
        raise DownloadError("文件名超过安全长度，无法完整保留原名。")
    return value


def digest_spec(node: dict) -> tuple[str, str] | None:
    # ASMR's `hash` is generally "workId/fileId", NOT a file checksum.
    for algorithm, length in (("sha256", 64), ("md5", 32)):
        value = node.get(algorithm)
        if value is not None:
            if not isinstance(value, str) or not re.fullmatch(rf"[0-9a-fA-F]{{{length}}}", value):
                raise DownloadError("上游文件校验值格式无效。")
            return algorithm, value.lower()
    return None


def validate_source_identity(record: dict, expected_work_id: str) -> None:
    """Only source_id identifies this edition; original_workno is a related work."""
    if "source_id" not in record:
        return
    try:
        actual = work_id(record["source_id"])
    except DownloadError:
        raise DownloadError("ASMR.ONE 的 source_id 不是有效 RJ 编号，已停止下载。") from None
    if actual != work_id(expected_work_id):
        raise DownloadError("ASMR.ONE 的 source_id 与任务作品编号不一致，已停止下载。")


def validate_track_identity(nodes: object, expected_work_id: str) -> None:
    """Reject explicit leaf ownership mismatches before building a download manifest."""
    if not isinstance(nodes, list):
        raise DownloadError("ASMR.ONE 文件树格式无效。")
    expected_number = int(work_id(expected_work_id)[2:])

    def check_number(value):
        valid = type(value) is int and value > 0 or isinstance(value, str) and re.fullmatch(r"[0-9]{1,10}", value) and int(value) > 0
        if not valid:
            raise DownloadError("文件树的作品编号类型或格式无效，已停止下载。")
        if int(value) != expected_number:
            raise DownloadError("文件树包含其他作品的文件，已停止整部作品下载。")

    stack = [(node, 0) for node in reversed(nodes)]
    visited = 0
    while stack:
        node, depth = stack.pop()
        visited += 1
        check_tree_limits(visited, depth)
        if not isinstance(node, dict):
            raise DownloadError("文件树节点格式无效。")
        if node.get("type") == "folder":
            children = node.get("children")
            if not isinstance(children, list):
                raise DownloadError("文件夹缺少完整子目录列表。")
            stack.extend((child, depth + 1) for child in reversed(children))
            continue
        if "work_id" in node:
            check_number(node["work_id"])
        if "work" in node:
            owner = node["work"]
            if not isinstance(owner, dict):
                raise DownloadError("文件树的作品归属字段类型无效，已停止下载。")
            for field in ("id", "work_id"):
                if field in owner:
                    check_number(owner[field])
            validate_source_identity(owner, expected_work_id)


def flatten_tree(nodes: object, hosts: frozenset[str]) -> list[dict]:
    if not isinstance(nodes, list):
        raise DownloadError("ASMR.ONE 文件树格式无效。")
    result: list[dict] = []
    paths: set[str] = set()
    stack = [(node, (), 0) for node in reversed(nodes)]
    visited = 0
    while stack:
        node, parent, depth = stack.pop()
        visited += 1
        check_tree_limits(visited, depth)
        if not isinstance(node, dict):
            raise DownloadError("文件树节点格式无效。")
        name = path_component(node.get("title"))
        components = (*parent, name)
        relative = "/".join(components)
        key = unicodedata.normalize("NFC", relative).casefold()
        if len(relative.encode("utf-8")) > 3000 or key in paths:
            raise DownloadError("文件树存在重名或过长路径；为避免遗漏已停止。")
        paths.add(key)
        if node.get("type") == "folder":
            children = node.get("children")
            if not isinstance(children, list):
                raise DownloadError("文件夹缺少完整子目录列表。")
            stack.extend((child, components, depth + 1) for child in reversed(children))
            continue
        url = node.get("mediaDownloadUrl") or node.get("mediaStreamUrl")
        if not url:
            raise DownloadError("文件树中有文件缺少下载地址；为避免不完整留存已停止。")
        size = node.get("size")
        if size is not None and (isinstance(size, bool) or not isinstance(size, int) or size < 0):
            raise DownloadError("上游文件大小无效。")
        result.append({"path": relative, "url": media_url(url, hosts), "size": size,
                       "digest": digest_spec(node), "sha256": None, "done": False,
                       "validator": None, "partialBytes": 0})
    if not result:
        raise DownloadError("作品没有可下载文件。")
    return result


class SafeTree:
    """All file operations use directory descriptors and O_NOFOLLOW, including parents."""
    def __init__(self, root: Path):
        self.root = root
        self.fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)

    def close(self):
        if self.fd >= 0:
            os.close(self.fd)
            self.fd = -1

    def __enter__(self):
        return self

    def __exit__(self, *args):
        self.close()

    @contextmanager
    def parent(self, relative: str, create: bool = False):
        parts = tuple(path_component(x) for x in relative.split("/"))
        fd = os.dup(self.fd)
        try:
            for component in parts[:-1]:
                if create:
                    try:
                        os.mkdir(component, 0o700, dir_fd=fd)
                    except FileExistsError:
                        pass
                nxt = os.open(component, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
                os.close(fd)
                fd = nxt
            yield fd, parts[-1]
        finally:
            os.close(fd)

    def open(self, relative: str, flags: int, create_parents: bool = False):
        with self.parent(relative, create_parents) as (parent, name):
            fd = os.open(name, flags | os.O_NOFOLLOW, 0o600, dir_fd=parent)
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            os.close(fd)
            raise DownloadError("暂存文件不是独立普通文件。")
        return os.fdopen(fd, "r+b" if flags & (os.O_WRONLY | os.O_RDWR) else "rb")

    def exists(self, relative: str) -> bool:
        try:
            with self.parent(relative) as (parent, name):
                return os.stat(name, dir_fd=parent, follow_symlinks=False) is not None
        except FileNotFoundError:
            return False

    def size(self, relative: str) -> int:
        with self.open(relative, os.O_RDONLY) as f:
            return os.fstat(f.fileno()).st_size

    def unlink(self, relative: str):
        try:
            with self.parent(relative) as (parent, name):
                os.unlink(name, dir_fd=parent)
        except FileNotFoundError:
            pass

    def rmdir_empty(self, relative: str):
        try:
            with self.parent(relative) as (parent, name):
                os.rmdir(name, dir_fd=parent)
                os.fsync(parent)
        except OSError as error:
            if error.errno not in (errno.ENOENT, errno.ENOTEMPTY, errno.EEXIST):
                raise

    def media_status(self, relative: str) -> str:
        """Stop at the first readable, nonempty audio/video file. Never follow links."""
        visited = 0
        saw_link = False

        def inspect(parent: int, name: str, depth: int) -> bool:
            nonlocal visited, saw_link
            check_tree_limits(visited, depth)
            fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
            try:
                with os.scandir(fd) as entries:
                    for entry in entries:
                        visited += 1
                        check_tree_limits(visited, depth)
                        if entry.name.startswith(".") or entry.name == "@eaDir":
                            continue
                        if entry.is_symlink():
                            saw_link = True
                        elif entry.is_dir(follow_symlinks=False):
                            if inspect(fd, entry.name, depth + 1):
                                return True
                        elif (entry.is_file(follow_symlinks=False)
                              and Path(entry.name).suffix.lower() in MEDIA_EXTENSIONS):
                            media = os.open(entry.name, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW, dir_fd=fd)
                            try:
                                info = os.fstat(media)
                                if stat.S_ISREG(info.st_mode) and info.st_size > 0:
                                    return True
                            finally:
                                os.close(media)
                return False
            finally:
                os.close(fd)

        with self.parent(relative) as (parent, name):
            mode = os.stat(name, dir_fd=parent, follow_symlinks=False).st_mode
            if stat.S_ISLNK(mode):
                return "link"
            if stat.S_ISDIR(mode) and inspect(parent, name, 0):
                return "present"
            return "link" if saw_link else "placeholder"

    def inventory(self, *, publish_permissions: bool = False) -> tuple[set[str], set[str]]:
        files, directories = set(), set()

        def walk(fd: int, prefix: str, depth: int):
            if depth > 33:
                raise DownloadError("本地作品目录超过安全深度。")
            for name in os.listdir(fd):
                path_component(name)
                relative = prefix + name
                info = os.stat(name, dir_fd=fd, follow_symlinks=False)
                if stat.S_ISDIR(info.st_mode):
                    directories.add(relative)
                    child = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
                    try:
                        walk(child, relative + "/", depth + 1)
                    finally:
                        os.close(child)
                elif stat.S_ISREG(info.st_mode) and info.st_nlink == 1:
                    files.add(relative)
                    if publish_permissions:
                        with self.open(relative, os.O_RDONLY) as f:
                            os.fchmod(f.fileno(), 0o644)
                else:
                    raise DownloadError("作品目录包含链接或异常文件，无法确认完整性。")
                if len(files) + len(directories) > 100_000:
                    raise DownloadError("本地作品目录超过安全文件数限制。")
            if publish_permissions:
                # Change the directory we actually walked, including empty directories.
                os.fchmod(fd, 0o755)
                os.fsync(fd)

        walk(self.fd, "", 0)
        return files, directories

    def move(self, source: str, destination: str):
        with self.parent(source) as (src_fd, src), self.parent(destination, True) as (dst_fd, dst):
            os.rename(src, dst, src_dir_fd=src_fd, dst_dir_fd=dst_fd)
            os.fsync(dst_fd)

    def write_json(self, relative: str, value: object):
        temporary = relative + ".tmp"
        self.unlink(temporary)
        with self.open(temporary, os.O_RDWR | os.O_CREAT | os.O_EXCL, True) as f:
            f.write(json.dumps(value, ensure_ascii=False, indent=2).encode("utf-8"))
            f.flush()
            os.fsync(f.fileno())
        self.move(temporary, relative)

    def read_json(self, relative: str):
        with self.open(relative, os.O_RDONLY) as f:
            value = f.read(16 * 1024 ** 2 + 1)
        if len(value) > 16 * 1024 ** 2:
            raise DownloadError("本地元数据过大。")
        return json.loads(value)

    def sha256(self, relative: str) -> str:
        h = hashlib.sha256()
        with self.open(relative, os.O_RDONLY) as f:
            while chunk := f.read(1024 * 1024):
                h.update(chunk)
        return h.hexdigest()


def rename_noreplace(source: Path, destination: Path):
    """Kernel-enforced no-clobber rename; never os.rename's replacing behavior."""
    libc = ctypes.CDLL(None, use_errno=True)
    with SafeTree(source.parent) as src, SafeTree(destination.parent) as dst:
        if sys.platform.startswith("linux"):
            function = getattr(libc, "renameat2", None)
            if function is None:
                raise DownloadError("系统缺少原子不覆盖重命名支持。")
            flags = 1  # RENAME_NOREPLACE
        elif sys.platform == "darwin":
            function = libc.renameatx_np
            flags = 4  # RENAME_EXCL
        else:
            raise DownloadError("当前系统不支持安全原子入库。")
        function.argtypes = (ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint)
        function.restype = ctypes.c_int
        if function(src.fd, os.fsencode(source.name), dst.fd, os.fsencode(destination.name), flags):
            number = ctypes.get_errno()
            if number in (errno.EEXIST, errno.ENOTEMPTY):
                raise DownloadError("目标作品目录已存在，未覆盖任何文件。")
            raise DownloadError("原子入库失败；文件仍保留在暂存目录。")
        os.fsync(dst.fd)
        os.fsync(src.fd)
