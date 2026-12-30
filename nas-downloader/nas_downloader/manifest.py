"""Public file previews and exact, persisted download scope.

Signed resource URLs stay in the private manifest and never identify a preview.
"""
from __future__ import annotations

import hashlib
import json
import re

from .config import DownloadError
from .safety import MAX_MANIFEST_ENTRIES, path_component, source_url, work_id

MAX_REQUEST_BYTES = 1024 * 1024
MAX_SELECTED_PATHS = MAX_MANIFEST_ENTRIES


def validate_selection(manifest_id, selected_paths) -> list[str] | None:
    if manifest_id is None and selected_paths is None:
        return None  # Legacy callers intentionally request the complete tree.
    if not isinstance(manifest_id, str) or not re.fullmatch(r"[0-9a-f]{64}", manifest_id):
        raise DownloadError("文件预览标识无效，请重新预览后选择下载范围。")
    if not isinstance(selected_paths, list) or not 1 <= len(selected_paths) <= MAX_SELECTED_PATHS:
        raise DownloadError("请至少选择一个文件或目录，且选择数量不能超过 50000 项。")
    result, seen, length = [], set(), 0
    for relative in selected_paths:
        if not isinstance(relative, str) or len(relative.encode("utf-8")) > 3000:
            raise DownloadError("所选文件路径无效或过长。")
        for part in relative.split("/"):
            path_component(part)
        length += len(relative.encode("utf-8"))
        if length > MAX_REQUEST_BYTES:
            raise DownloadError("下载范围过大，请选择父目录或减少所选项。")
        if relative not in seen:
            seen.add(relative)
            result.append(relative)
    return result


def manifest_id(work: str, source: str, files: list[dict], directories: list[str]) -> str:
    entries = [{"path": path, "type": "directory", "size": None, "checksum": None}
               for path in directories]
    entries.extend({"path": item["path"], "type": "file", "size": item["size"],
                    "checksum": item.get("digest")} for item in files)
    value = {"version": 1, "workId": work_id(work), "sourceUrl": source_url(source),
             "entries": sorted(entries, key=lambda item: item["path"])}
    encoded = json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def public_preview(manifest: dict) -> dict:
    files = manifest["files"]
    return {
        "workId": manifest["workId"], "sourceUrl": manifest["sourceUrl"], "title": manifest["title"],
        "manifestId": manifest["manifestId"],
        "entries": [{"path": path, "type": "directory", "size": None} for path in manifest["directories"]]
        + [{"path": item["path"], "type": "file", "size": item["size"]} for item in files],
        "totalFiles": len(files), "totalBytes": sum(item["size"] or 0 for item in files),
        "unknownSizeFiles": sum(item["size"] is None for item in files),
    }


def select_manifest(manifest: dict, expected_id, selected_paths) -> tuple[list[dict], list[str]]:
    selected = validate_selection(expected_id, selected_paths)
    files, directories = manifest["files"], manifest["directories"]
    if selected is None:
        return files, directories
    if expected_id != manifest["manifestId"]:
        raise DownloadError("作品文件清单已变化，请重新预览并确认下载范围。")
    file_paths = {item["path"] for item in files}
    directory_paths = set(directories)
    if not set(selected) <= file_paths | directory_paths:
        raise DownloadError("所选路径不在作品文件清单中，请重新预览。")
    selected_files = set(selected) & file_paths
    selected_directories = set(selected) & directory_paths

    def ancestors(path: str):
        parts = path.split("/")
        return ("/".join(parts[:index]) for index in range(1, len(parts)))

    def inside_selected_directory(path: str) -> bool:
        return path in selected_directories or any(parent in selected_directories for parent in ancestors(path))

    chosen = [item for item in files if item["path"] in selected_files or inside_selected_directory(item["path"])]
    if not chosen:
        raise DownloadError("所选范围没有文件，请至少选择一个可下载文件。")
    # Keep empty folders only when explicitly selected or inside a selected folder.
    needed = {path for path in directories if inside_selected_directory(path)}
    for path in [*needed, *(item["path"] for item in chosen)]:
        needed.update(ancestors(path))
    return chosen, [path for path in directories if path in needed]
