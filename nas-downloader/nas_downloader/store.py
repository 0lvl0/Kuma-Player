from __future__ import annotations

import json
import math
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
JOB_WITH_PROGRESS = """
    SELECT j.value, t.file_index, t.partial_bytes, t.updated_at
    FROM jobs AS j LEFT JOIN transfer_progress AS t ON j.id = t.job_id
"""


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
    # The private total is a lower bound until every selected size is known.
    # Keep the downloaded byte count, but don't advertise a partial denominator.
    if job["completedFiles"] < job["totalFiles"] and any(item.get("size") is None for item in job.get("files") or ()):
        result["totalBytes"] = 0
    if job["totalFiles"] and job["state"] != "exists":
        # completedFiles counts verified transfers. Older failures did not
        # record whether a file was in flight, so leave their failure count out.
        result["succeededFiles"] = job["completedFiles"]
        if job["state"] != "failed":
            result["failedFiles"] = 0
        elif "failedFiles" in job:
            result["failedFiles"] = job["failedFiles"]
    if job["state"] in ("failed", "scan_pending"):
        # Send a relative delay so clients need not share the NAS clock. Null
        # means only an explicit retry can resume this job.
        pending = job.get("autoRetry", False) if job["state"] == "failed" else not job.get("scanRequiresAction", False)
        result["retryInSeconds"] = max(0, math.ceil(job.get("nextAttempt", 0) - time.time())) if pending else None
    try:
        result["workId"] = historical_work_id(result["workId"])
    except DownloadError:
        pass  # Preserve readable history for legacy ids outside the current range.
    return result


def read_job(row) -> dict:
    value, index, partial, updated_at = row
    job = json.loads(value)
    if index is not None:
        item = job["files"][index]
        job["downloadedBytes"] += partial - item.get("partialBytes", 0)
        item["partialBytes"] = partial
        job["updatedAt"] = updated_at
    return job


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
        # One file is in flight per job. Keep its frequent byte-count updates separate
        # from the private file manifest until the next complete job checkpoint.
        self.db.execute("""CREATE TABLE IF NOT EXISTS transfer_progress (
            job_id TEXT PRIMARY KEY, file_index INTEGER NOT NULL,
            partial_bytes INTEGER NOT NULL, updated_at TEXT NOT NULL
        )""")
        # A rollback may run an older writer that only knows jobs.value. Keep
        # invalidation in SQLite so stale byte counts cannot survive its writes.
        self.db.execute("""CREATE TRIGGER IF NOT EXISTS clear_transfer_progress
            AFTER UPDATE OF value ON jobs BEGIN
                DELETE FROM transfer_progress WHERE job_id = NEW.id;
            END""")
        self.db.commit()
        self._paused = set()
        with self.lock:
            interrupted = []
            for job in self._jobs():
                if job["pauseRequested"]:
                    self._paused.add(job["id"])
                if job["state"] in ACTIVE_STATES:
                    interrupted.append((job["id"], job.get("committed")))
            for job_id, committed in interrupted:
                self.update(job_id, state="scan_pending" if committed else "queued", error=None)

    def close(self):
        with self.lock:
            self.db.close()

    def _jobs(self, *, oldest_first=False):
        # Callers own the lock. Keep at most one private manifest at a time
        # when polling a queue that may have hundreds of completed works.
        order = "ASC" if oldest_first else "DESC"
        for row in self.db.execute(JOB_WITH_PROGRESS + " ORDER BY j.rowid " + order):
            yield read_job(row)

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
            row = self.db.execute(JOB_WITH_PROGRESS + " WHERE j.id=?", (job_id,)).fetchone()
            if row is None:
                raise DownloadError("下载任务不存在。")
            return read_job(row)

    def pause_requested(self, job_id: str) -> bool:
        # Store is the queue's only writer. Publish pause changes only after commit.
        with self.lock:
            return job_id in self._paused

    def checkpoint_transfer(self, job_id: str, index: int, partial_bytes: int):
        with self.lock, self.db:
            self.db.execute("INSERT OR REPLACE INTO transfer_progress VALUES (?, ?, ?, ?)",
                            (job_id, index, partial_bytes, now()))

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
            with self.db:
                self.db.execute("UPDATE jobs SET value=? WHERE id=?", (json.dumps(job, ensure_ascii=False), job_id))
            if job["pauseRequested"]:
                self._paused.add(job_id)
            else:
                self._paused.discard(job_id)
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
