from __future__ import annotations

import json
import re
import sqlite3
import threading
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path

from .config import DownloadError
from .manifest import validate_selection
from .safety import source_url, work_id

PUBLIC_FIELDS = ("id", "workId", "title", "sourceUrl", "state", "totalFiles", "completedFiles", "totalBytes", "downloadedBytes", "currentFile", "error", "destination", "createdAt", "updatedAt")
ACTIVE_STATES = ("preparing", "downloading", "verifying")


class ScopeConflict(DownloadError):
    pass


def ensure_matching_scope(job: dict, manifest_id, selected_paths):
    old_paths = None if job.get("selectedPaths") is None else set(job["selectedPaths"])
    new_paths = None if selected_paths is None else set(selected_paths)
    if job.get("manifestId") != manifest_id or old_paths != new_paths:
        raise ScopeConflict("该作品已有不同下载范围的任务，请查看现有任务；本次选择未提交。")


def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def historical_work_id(value: str) -> str:
    # Older services accepted up to ten digits, including leading-zero aliases.
    if isinstance(value, str) and re.fullmatch(r"RJ[0-9]{1,10}", value.strip(), re.IGNORECASE):
        return work_id("RJ" + str(int(value.strip()[2:])))
    return work_id(value)


def public_job(job: dict) -> dict:
    result = {key: job[key] for key in PUBLIC_FIELDS}
    try:
        result["workId"] = historical_work_id(result["workId"])
    except DownloadError:
        pass  # Preserve readable history for legacy ids outside the current range.
    return result


class Store:
    def __init__(self, path: Path):
        self.lock = threading.RLock()
        self._prefer_retry = False
        if path.is_symlink():
            raise DownloadError("状态数据库不能是符号链接。")
        self.db = sqlite3.connect(path, check_same_thread=False)
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute("PRAGMA synchronous=FULL")
        self.db.execute("CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, work_id TEXT UNIQUE NOT NULL, value TEXT NOT NULL)")
        self.db.commit()
        with self.lock:
            interrupted = [(job["id"], job.get("committed")) for job in self._jobs() if job["state"] in ACTIVE_STATES]
            for job_id, committed in interrupted:
                self.update(job_id, state="scan_pending" if committed else "queued", error=None)

    def close(self):
        with self.lock:
            self.db.close()

    def _jobs(self, *, oldest_first=False):
        # Callers own the lock. Keep at most one private manifest at a time
        # when polling a queue that may have hundreds of completed works.
        order = "ASC" if oldest_first else "DESC"
        for row in self.db.execute("SELECT value FROM jobs ORDER BY rowid " + order):
            yield json.loads(row[0])

    def all(self) -> list[dict]:
        with self.lock:
            return list(self._jobs())

    def public_jobs(self) -> list[dict]:
        with self.lock:
            return [public_job(job) for job in self._jobs()]

    def count(self) -> int:
        with self.lock:
            return self.db.execute("SELECT count(*) FROM jobs").fetchone()[0]

    def get(self, job_id: str) -> dict:
        with self.lock:
            row = self.db.execute("SELECT value FROM jobs WHERE id=?", (job_id,)).fetchone()
            if row is None:
                raise DownloadError("下载任务不存在。")
            return json.loads(row[0])

    def find_work(self, work: str) -> dict | None:
        canonical = work_id(work)
        with self.lock:
            # Also recognize pre-normalization rows without rewriting their directory
            # or publication identity. An alias must never create a second task.
            for row in self.db.execute("SELECT work_id, id FROM jobs ORDER BY rowid"):
                try:
                    matches = historical_work_id(row[0]) == canonical
                except DownloadError:
                    matches = False
                if matches:
                    return self.get(row[1])
        return None

    def create(self, work: str, source: str, *, manifest_id=None, selected_paths=None, prepared=None) -> dict:
        work, source = work_id(work), source_url(source)
        selected = validate_selection(manifest_id, selected_paths)
        with self.lock:
            existing = self.find_work(work)
            if existing:
                ensure_matching_scope(existing, manifest_id, selected)
                return existing
            job = {
                "id": str(uuid.uuid4()), "workId": work, "title": work, "sourceUrl": source,
                "state": "queued", "totalFiles": 0, "completedFiles": 0, "totalBytes": 0,
                "downloadedBytes": 0, "currentFile": None, "error": None, "destination": None,
                "createdAt": now(), "updatedAt": now(), "files": None, "metadata": None,
                "pauseRequested": False, "committed": False, "nextAttempt": 0, "autoRetry": False,
                "layoutVersion": 2, "publicationIdentity": None,
                "manifestId": manifest_id, "selectedPaths": selected,
            }
            if prepared is not None:
                job.update(prepared)
            self.db.execute("INSERT INTO jobs VALUES (?, ?, ?)", (job["id"], work, json.dumps(job, ensure_ascii=False)))
            self.db.commit()
            return job

    def update(self, job_id: str, **patch) -> dict:
        with self.lock:
            job = self.get(job_id)
            job.update(patch)
            job["updatedAt"] = now()
            self.db.execute("UPDATE jobs SET value=? WHERE id=?", (json.dumps(job, ensure_ascii=False), job_id))
            self.db.commit()
            return job

    def pause(self, job_id: str) -> dict:
        with self.lock:
            job = self.get(job_id)
            if job["state"] in ("completed", "exists"):
                return job
            return self.update(job_id, pauseRequested=True, state="paused", error=None, currentFile=None, autoRetry=False)

    def retry(self, job_id: str) -> dict:
        with self.lock:
            job = self.get(job_id)
            if job["state"] not in ("paused", "failed", "scan_pending"):
                raise DownloadError("只有暂停、失败或等待扫描的任务可以重试。")
            return self.update(job_id, pauseRequested=False, state="scan_pending" if job["committed"] else "queued",
                               error=None, nextAttempt=0, scanRequiresAction=False, scanTimeouts=0)

    def take(self) -> dict | None:
        with self.lock:
            # Long scans can outlast the retry delay. Alternate when both kinds
            # are ready, keeping only ids while walking the private manifests.
            queued = retry = None
            deadline = time.time()
            for job in self._jobs(oldest_first=True):
                if job["pauseRequested"]:
                    continue
                if job["state"] == "queued" and queued is None:
                    queued = job["id"]
                # Pre-upgrade scan_pending records have no scanRequiresAction field.
                scan_due = job["state"] == "scan_pending" and not job.get("scanRequiresAction", False)
                download_due = job["state"] == "failed" and job.get("autoRetry", False)
                due = job.get("nextAttempt", 0)
                if (scan_due or download_due) and due <= deadline and (retry is None or due < retry[0]):
                    retry = (due, job["id"])
                if queued and retry and not self._prefer_retry:
                    break
            if retry and (self._prefer_retry or queued is None):
                self._prefer_retry = False
                return self.update(retry[1], state="preparing", error=None)
            if queued is None:
                return None
            self._prefer_retry = retry is not None
            return self.update(queued, state="preparing", error=None)
