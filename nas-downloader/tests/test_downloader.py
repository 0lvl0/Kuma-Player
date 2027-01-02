from __future__ import annotations

import hashlib
import json
import os
import shutil
import socket
import sqlite3
import stat
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from pathlib import Path
from unittest.mock import patch

import requests

from nas_downloader import __version__
from nas_downloader.config import Config, DownloadError, Paused, RetryableDownloadError
from nas_downloader.remote import Kikoeru, Remote
from nas_downloader.safety import SafeTree, flatten_tree, media_url, rename_noreplace, source_url, work_id
from nas_downloader.server import Server
from nas_downloader.store import Store, public_job
from nas_downloader.worker import Worker, part_path, redacted_metadata

API = "https://api.asmr-200.com"
CDN = "https://raw.kiko-play-niptan.one"


class Response:
    def __init__(self, body=b"", *, status=200, headers=None, error=None, callback=None):
        self.body = body
        self.status_code = status
        self.headers = {"Content-Length": str(len(body)), **(headers or {})}
        self.closed = False
        self.error = error
        self.callback = callback

    def iter_content(self, _size):
        if self.body:
            yield self.body
        if self.callback:
            self.callback()
        if self.error:
            raise self.error

    def close(self):
        self.closed = True

    def json(self):
        return json.loads(self.body)

    @property
    def content(self):
        return self.body


class FakeRemote:
    def __init__(self, nodes=None, content=None):
        self.nodes = nodes if nodes is not None else [
            {"type": "folder", "title": "音频", "children": [
                {"type": "audio", "title": "01.wav", "hash": "123456/900", "size": 4,
                 "mediaDownloadUrl": CDN + "/audio", "mediaStreamUrl": CDN + "/compressed", "sha256": hashlib.sha256(b"abcd").hexdigest()}]},
            {"type": "text", "title": "说明.txt", "size": 5, "mediaDownloadUrl": CDN + "/readme"},
            {"type": "other", "title": "附赠.zip", "size": 3, "mediaDownloadUrl": CDN + "/zip"},
            {"type": "folder", "title": "空文件夹", "children": []},
        ]
        self.content = content or {CDN + "/audio": b"abcd", CDN + "/readme": b"hello", CDN + "/zip": b"zip", CDN + "/cover?signature=PRIVATE": b"jpg"}
        self.requests = []
        self.json_requests = []
        self.scripted = {}
        self.metadata = {"id": 123456, "title": "测试作品", "mainCoverUrl": CDN + "/cover?signature=PRIVATE", "token": "SECRET"}

    def json(self, url):
        self.json_requests.append(url)
        if "/api/work/" in url:
            return self.metadata
        return self.nodes

    def get(self, url, headers=None):
        headers = headers or {}
        self.requests.append((url, headers.copy()))
        if self.scripted.get(url):
            return self.scripted[url].pop(0)
        body = self.content[url]
        if headers.get("Range"):
            offset = int(headers["Range"].split("=")[1].split("-")[0])
            return Response(body[offset:], status=206, headers={"ETag": '"v1"', "Content-Range": f"bytes {offset}-{len(body)-1}/{len(body)}"})
        return Response(body, headers={"ETag": '"v1"'})


class FakeKikoeru:
    def __init__(self):
        self.exists = False
        self.scanned = True
        self.scan_calls = 0
        self.contains_calls = 0
        self.error = None

    def contains(self, code):
        self.contains_calls += 1
        if self.error:
            raise self.error
        return self.exists

    def scan_and_wait(self, code, cancelled):
        cancelled()
        self.scan_calls += 1
        return self.scanned


class Base(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name).resolve()
        self.config = Config(library=self.root / "library", staging=self.root / "staging", data=self.root / "data",
                             token="t" * 40, proxy_url="http://proxy:7890", kikoeru_url="http://192.168.0.2:8888",
                             min_free_bytes=0, retry_delay=0, scan_timeout=1)
        self.config.validate()
        self.store = Store(self.config.data / "jobs.sqlite3")
        self.remote = FakeRemote()
        self.kikoeru = FakeKikoeru()
        self.worker = Worker(self.config, self.store, self.remote, self.kikoeru)

    def tearDown(self):
        self.store.close()
        self.temporary.cleanup()

    def job(self, source=API):
        return self.store.create("RJ123456", source)

    def process(self, job=None):
        job = job or self.job()
        self.worker.process(job["id"])
        return self.store.get(job["id"])


class SafetyTests(Base):
    def test_ids_and_fixed_sources(self):
        self.assertEqual(work_id("rj00123456"), "RJ123456")
        self.assertEqual(work_id(" RJ123 "), "RJ000123")
        for invalid in ("../RJ123456", "RJ", "RJ000000", "RJ123456789", 123456):
            with self.assertRaises(DownloadError):
                work_id(invalid)
        for invalid in ("http://api.asmr-200.com", "https://api.asmr-200.com.evil.test", API + "/x", API + "?key=1", "https://x:secret@api.asmr-200.com"):
            with self.assertRaises(DownloadError):
                source_url(invalid)

    def test_url_rejects_private_ips_and_host_confusion(self):
        for invalid in ("https://127.0.0.1/a", "https://raw.kiko-play-niptan.one.evil.test/a", CDN + ":443/a", CDN + "/a#fragment", "https://x:secret@raw.kiko-play-niptan.one/a"):
            with self.assertRaises(DownloadError):
                media_url(invalid, self.config.media_hosts)

    def test_preview_accepts_only_the_three_desktop_cdn_hosts_by_default(self):
        for host in ("raw", "fast", "large"):
            url = f"https://{host}.kiko-play-niptan.one/track"
            nodes = [{"type": "audio", "title": "track.mp3", "mediaDownloadUrl": url}]
            self.assertEqual(flatten_tree(nodes, self.config.media_hosts)[0]["url"], url)
        for host in ("other.kiko-play-niptan.one", "fast.kiko-play-niptan.one.example.org"):
            with self.assertRaises(DownloadError):
                media_url(f"https://{host}/track", self.config.media_hosts)

    def test_full_tree_preserves_other_files_and_prefers_download(self):
        files = flatten_tree(self.remote.nodes, self.config.media_hosts)
        self.assertEqual([f["path"] for f in files], ["音频/01.wav", "说明.txt", "附赠.zip"])
        self.assertEqual(files[0]["url"], CDN + "/audio")
        self.assertEqual(files[1]["digest"], None)

    def test_unsafe_paths_duplicates_and_unavailable_leaf_fail_entire_job(self):
        for name in ("../outside", "/tmp/file", "a\\b", "..", "a\x00b"):
            with self.assertRaises(DownloadError):
                flatten_tree([{"type": "other", "title": name, "mediaDownloadUrl": CDN + "/file"}], self.config.media_hosts)
        with self.assertRaises(DownloadError):
            flatten_tree([{"type": "other", "title": "README.txt"}], self.config.media_hosts)
        with self.assertRaises(DownloadError):
            flatten_tree([{"type": "text", "title": name, "mediaDownloadUrl": CDN + "/file"} for name in ("readme.txt", "README.txt")], self.config.media_hosts)

    @unittest.skipUnless(os.name == "posix", "Requires POSIX directory descriptors and no-follow flags")
    def test_symlink_parent_never_written(self):
        target = self.root / "elsewhere"
        target.mkdir()
        (self.config.staging / "escape").symlink_to(target, target_is_directory=True)
        with SafeTree(self.config.staging) as tree:
            with self.assertRaises(OSError):
                tree.open("escape/secret", os.O_RDWR | os.O_CREAT, True)
        self.assertFalse((target / "secret").exists())

    @unittest.skipUnless(os.name == "posix", "Requires POSIX directory descriptors and no-follow flags")
    def test_hardlinked_file_is_not_opened_for_writing(self):
        secret = self.root / "secret"
        secret.write_text("original")
        os.link(secret, self.config.staging / "hardlink")
        with SafeTree(self.config.staging) as tree:
            with self.assertRaises(DownloadError):
                tree.open("hardlink", os.O_RDWR)
        self.assertEqual(secret.read_text(), "original")

    @unittest.skipUnless(os.name == "posix", "Symlink creation is not generally available on Windows")
    def test_configuration_rejects_nested_staging_and_symlinks(self):
        with self.assertRaises(DownloadError):
            replace(self.config, staging=self.config.library / ".incoming").validate()
        alias = self.root / "alias"
        alias.symlink_to(self.config.library, target_is_directory=True)
        with self.assertRaises(DownloadError):
            replace(self.config, library=alias).validate()

    @unittest.skipUnless(os.name == "posix", "Requires kernel no-replace rename")
    def test_atomic_rename_never_replaces_existing_directory(self):
        source, target = self.config.staging / "payload", self.config.library / "RJ123456"
        source.mkdir()
        target.mkdir()
        (target / "original").write_text("keep")
        with self.assertRaises(DownloadError):
            rename_noreplace(source, target)
        self.assertTrue(source.is_dir())
        self.assertEqual((target / "original").read_text(), "keep")


@unittest.skipUnless(os.name == "posix", "Full publication requires POSIX SafeTree and atomic no-replace rename")
class WorkerTests(Base):
    def test_permissions_use_descriptors_and_reject_links(self):
        payload = self.config.staging / "payload"
        empty = payload / "folder/empty"
        empty.mkdir(parents=True, mode=0o700)
        track = payload / "folder/track.wav"
        track.write_bytes(b"test")
        with patch("os.chmod", side_effect=NotImplementedError):
            self.worker.publish_permissions(payload)
        for directory in (payload, empty.parent, empty):
            self.assertEqual(stat.S_IMODE(directory.stat().st_mode), 0o755)
        self.assertEqual(stat.S_IMODE(track.stat().st_mode), 0o644)
        outside = self.config.staging / "private"
        outside.mkdir(mode=0o700)
        (empty / "link").symlink_to(outside, target_is_directory=True)
        with self.assertRaises(DownloadError):
            self.worker.publish_permissions(payload)
        self.assertEqual(stat.S_IMODE(outside.stat().st_mode), 0o700)

    def assert_identity_rejected_before_file_writes(self, job):
        self.assertEqual(job["state"], "failed")
        self.assertIsNone(job["files"])
        self.assertEqual(self.remote.requests, [])
        self.assertEqual(list(self.config.library.iterdir()), [])
        self.assertEqual(list(self.config.staging.iterdir()), [])
        self.assertEqual(self.kikoeru.scan_calls, 0)

    def test_metadata_id_mismatch_stops_before_requesting_tracks(self):
        self.remote.metadata["id"] = 654321
        self.assert_identity_rejected_before_file_writes(self.process())
        self.assertEqual(len(self.remote.json_requests), 1)

    def test_matching_metadata_cannot_hide_mismatched_track_work_id(self):
        # A late mismatched leaf rejects the whole tree, including preceding valid files.
        self.remote.nodes[0]["children"][0]["work"] = {"id": 123456, "source_id": "RJ123456"}
        self.remote.nodes[2]["work"] = {"id": 654321, "source_id": "RJ654321"}
        self.assert_identity_rejected_before_file_writes(self.process())

    def test_matching_numeric_id_cannot_hide_mismatched_track_source_id(self):
        self.remote.nodes[0]["children"][0]["work"] = {"id": 123456, "source_id": "RJ654321"}
        self.assert_identity_rejected_before_file_writes(self.process())

    def test_metadata_source_id_mismatch_stops_before_requesting_tracks(self):
        self.remote.metadata["source_id"] = "RJ654321"
        self.assert_identity_rejected_before_file_writes(self.process())
        self.assertEqual(len(self.remote.json_requests), 1)

    def test_matching_track_work_id_and_source_allow_unrelated_original_workno(self):
        self.remote.metadata.update(source_id="RJ00123456", original_workno="RJ654321")
        self.remote.nodes[0]["children"][0].update(work_id="123456", work={"id": 123456, "source_id": "RJ123456", "original_workno": "RJ654321"})
        self.assertEqual(self.process()["state"], "completed")

    def test_missing_track_ownership_and_metadata_source_id_remain_compatible(self):
        self.assertNotIn("source_id", self.remote.metadata)
        self.assertNotIn("work", self.remote.nodes[0]["children"][0])
        self.assertEqual(self.process()["state"], "completed")

    def test_invalid_or_mismatched_explicit_track_identity_stops_all_files(self):
        cases = [
            {"work_id": 654321}, {"work_id": None}, {"work_id": True}, {"work_id": 123456.0},
            {"work_id": "RJ123456"}, {"work": None}, {"work": []},
            {"work": {"id": None}}, {"work": {"id": True}}, {"work": {"id": 123456.0}},
            {"work": {"work_id": 654321}}, {"work": {"source_id": None}},
            {"work": {"source_id": 123456}}, {"work": {"source_id": "BJ123456"}},
        ]
        for identity in cases:
            with self.subTest(identity=identity):
                self.remote.nodes[0]["children"][0].pop("work", None)
                self.remote.nodes[0]["children"][0].pop("work_id", None)
                self.remote.nodes[0]["children"][0].update(identity)
                self.assert_identity_rejected_before_file_writes(self.process())

    def test_invalid_metadata_source_id_never_reaches_tracks(self):
        for value in (None, 123456, True, [], "", "BJ123456", "RJnot-a-number"):
            with self.subTest(value=value):
                self.remote.json_requests.clear()
                self.remote.metadata["source_id"] = value
                self.assert_identity_rejected_before_file_writes(self.process())
                self.assertEqual(len(self.remote.json_requests), 1)

    def test_complete_download_retains_original_tree_and_attachment_bytes(self):
        job = self.process()
        self.assertEqual(job["state"], "completed", job["error"])
        final = self.config.library / "RJ123456"
        self.assertEqual((final / "音频/01.wav").read_bytes(), b"abcd")
        self.assertEqual((final / "说明.txt").read_bytes(), b"hello")
        self.assertEqual((final / "附赠.zip").read_bytes(), b"zip")
        self.assertTrue((final / "空文件夹").is_dir())
        self.assertEqual(job["completedFiles"], job["totalFiles"])
        self.assertEqual(job["downloadedBytes"], job["totalBytes"])
        self.assertEqual(self.kikoeru.scan_calls, 1)
        self.assertEqual(stat.S_IMODE(final.stat().st_mode), 0o755)
        self.assertEqual(stat.S_IMODE((final / "音频/01.wav").stat().st_mode), 0o644)
        self.assertEqual({str(p.relative_to(final)) for p in final.rglob("*") if p.is_file()}, {"音频/01.wav", "说明.txt", "附赠.zip"})
        self.assertFalse((final / ".kuma-source").exists())
        self.assertFalse((final / ".kuma-import.json").exists())
        self.assertEqual(job["totalFiles"], 3)
        self.assertEqual(job["layoutVersion"], 2)
        self.assertEqual(job["publicationIdentity"], {"device": final.stat().st_dev, "inode": final.stat().st_ino})
        self.assertEqual(len(job["files"]), 3)
        self.assertTrue(all(len(item["sha256"]) == 64 for item in job["files"]))
        self.assertNotIn(CDN + "/cover?signature=PRIVATE", [url for url, _ in self.remote.requests])
        self.assertFalse((self.config.staging / job["id"]).exists())

    def test_final_walk_allows_list_and_pause_and_rechecks_before_publish(self):
        job = self.job()
        entered, release = threading.Event(), threading.Event()
        original = self.worker.existing_directory

        def delayed_lookup(code):
            if self.store.get(job["id"])["state"] == "verifying":
                entered.set()
                release.wait(5)
            return original(code)

        with patch.object(self.worker, "existing_directory", side_effect=delayed_lookup), ThreadPoolExecutor(2) as pool:
            download = pool.submit(self.process, job)
            try:
                self.assertTrue(entered.wait(3))
                self.assertEqual(pool.submit(self.store.all).result(2)[0]["state"], "verifying")
                self.assertEqual(pool.submit(self.store.pause, job["id"]).result(2)["state"], "paused")
            finally:
                release.set()
            self.assertEqual(download.result(3)["state"], "paused")
        self.assertFalse((self.config.library / job["workId"]).exists())
        self.assertTrue((self.config.staging / job["id"] / "payload/说明.txt").is_file())
        self.assertEqual(self.kikoeru.scan_calls, 0)

    def test_final_walk_sees_external_alias_and_preserves_both_trees(self):
        alias = self.config.library / "other" / "[RJ00123456] existing"
        original = self.worker.publish_permissions

        def import_during_download(payload):
            original(payload)
            alias.mkdir(parents=True)

        with patch.object(self.worker, "publish_permissions", side_effect=import_during_download):
            job = self.process()
        self.assertEqual(job["state"], "failed")
        self.assertTrue(alias.is_dir())
        self.assertFalse((self.config.library / job["workId"]).exists())
        self.assertTrue((self.config.staging / job["id"] / "payload/说明.txt").is_file())

    def test_staging_cleanup_keeps_nonempty_parts_and_does_not_follow_links(self):
        job = self.job()
        root = self.config.staging / job["id"]
        parts = root / "parts"
        parts.mkdir(parents=True)
        (parts / "keep").write_bytes(b"mine")
        self.assertEqual(self.process(job)["state"], "completed")
        self.assertEqual((parts / "keep").read_bytes(), b"mine")
        other = self.root / "other"
        (other / "parts").mkdir(parents=True)
        root.rename(self.root / "saved")
        root.symlink_to(other, target_is_directory=True)
        self.worker.remove_empty_staging(job["id"])
        self.assertTrue((other / "parts").is_dir())

    def test_source_url_is_per_job(self):
        self.process(self.job("https://api.asmr-100.com"))
        self.assertTrue(all(url.startswith("https://api.asmr-100.com/") for url in self.remote.json_requests))

    def test_existing_kikoeru_index_prevents_network_and_writes(self):
        self.kikoeru.exists = True
        job = self.process()
        self.assertEqual(job["state"], "exists")
        self.assertEqual(self.remote.json_requests, [])
        self.assertEqual(list(self.config.library.iterdir()), [])

    def test_existing_unindexed_directory_is_not_overwritten(self):
        existing = self.config.library / "作品分类" / "[RJ123456] 已存在"
        existing.mkdir(parents=True)
        (existing / "track.flac").write_bytes(b"audio")
        (existing / "keep").write_text("original")
        job = self.process()
        self.assertEqual(job["state"], "exists")
        self.assertEqual(self.remote.requests, [])
        self.assertEqual((existing / "keep").read_text(), "original")

    def test_scan_pending_retry_does_not_redownload(self):
        self.kikoeru.scanned = False
        job = self.process()
        self.assertEqual(job["state"], "scan_pending")
        self.assertEqual((public_job(job)["succeededFiles"], public_job(job)["failedFiles"]), (3, 0))
        downloads = len(self.remote.requests)
        self.kikoeru.scanned = True
        self.store.retry(job["id"])
        self.worker.process(job["id"])
        self.assertEqual(self.store.get(job["id"])["state"], "completed")
        self.assertEqual(len(self.remote.requests), downloads)

    def test_three_unconfirmed_scans_survive_restart_and_require_manual_retry(self):
        self.kikoeru.scanned = False
        job = self.process()
        downloads = len(self.remote.requests)
        for _ in range(2):
            self.assertIsNone(self.store.take(), "wait for the five-minute delay")
            self.store.update(job["id"], nextAttempt=0)
            job = self.process(self.store.take())
            self.store.close()
            self.store = self.worker.store = Store(self.config.data / "jobs.sqlite3")
        self.assertEqual(self.kikoeru.scan_calls, 3)
        self.assertEqual(job["state"], "scan_pending")
        self.assertTrue(job["committed"] and job["scanRequiresAction"])
        self.assertIn("手动重试", public_job(job)["error"])
        self.assertNotIn("scanTimeouts", public_job(job))
        with patch("time.time", return_value=10**12):
            self.assertIsNone(self.store.take())
        self.store.retry(job["id"])
        job = self.process(self.store.take())
        self.assertFalse(job["scanRequiresAction"])
        self.store.update(job["id"], nextAttempt=0)
        self.kikoeru.scanned = True
        self.assertEqual(self.process(self.store.take())["state"], "completed")
        self.assertEqual(len(self.remote.requests), downloads)

    def test_two_slow_scans_do_not_starve_a_new_download(self):
        self.remote.nodes = [self.remote.nodes[1]]  # text only
        clock = [2_000_000_000]

        def scan(code, cancelled):
            cancelled()
            clock[0] += 600
            return code == "RJ123458"

        with patch("time.time", side_effect=lambda: clock[0]), patch.object(self.kikoeru, "scan_and_wait", scan):
            for code in ("RJ123456", "RJ123457", "RJ123458"):
                self.store.create(code, API)
                self.remote.metadata["id"] = int(code[2:])
                job = self.store.take()
                self.assertEqual(job["workId"], code)
                result = self.process(job)
                self.assertEqual(result["state"], "completed" if code == "RJ123458" else "scan_pending")
            self.store.create("RJ123459", API)
            self.assertEqual(self.store.take()["workId"], "RJ123456")
            self.assertEqual(self.store.take()["workId"], "RJ123459")
            self.assertEqual(self.store.take()["workId"], "RJ123457")

    def test_connection_errors_do_not_count_as_unconfirmed_scans(self):
        job = self.job()
        outcomes = [False, False, RetryableDownloadError("暂时离线。"), False, True]
        with patch.object(self.kikoeru, "scan_and_wait", side_effect=outcomes):
            for count in (1, 2, 0, 1, 0):
                self.store.update(job["id"], nextAttempt=0)
                job = self.process(self.store.take())
                self.assertFalse(job["scanRequiresAction"])
                self.assertEqual(job["scanTimeouts"], count)
        self.assertEqual(job["state"], "completed")

    def test_restart_after_rename_before_db_commit_recovers_without_marker(self):
        job = self.job()
        def rename_then_crash(source, destination):
            rename_noreplace(source, destination)
            raise SystemExit("simulated process termination")
        with patch("nas_downloader.worker.rename_noreplace", side_effect=rename_then_crash):
            with self.assertRaises(SystemExit):
                self.worker.process(job["id"])
        before = self.store.get(job["id"])
        self.assertFalse(before["committed"])
        self.assertIsNotNone(before["publicationIdentity"])
        self.assertFalse((self.config.library / "RJ123456/.kuma-import.json").exists())
        downloads = len(self.remote.requests)
        self.store.close()
        self.store = Store(self.config.data / "jobs.sqlite3")
        self.worker.store = self.store
        result = self.process(job)
        self.assertEqual(result["state"], "completed")
        self.assertEqual(len(self.remote.requests), downloads)
        self.assertFalse((self.config.staging / job["id"]).exists())

    def test_transient_scan_failure_and_timeout_still_recover_automatically(self):
        with patch.object(self.kikoeru, "scan_and_wait", side_effect=RetryableDownloadError("暂时离线。")):
            job = self.process()
        self.assertEqual(job["state"], "scan_pending")
        self.assertIsNone(self.store.take())
        downloads = len(self.remote.requests)
        self.store.update(job["id"], nextAttempt=0)
        self.kikoeru.scanned = False
        self.assertEqual(self.process(self.store.take())["state"], "scan_pending")
        self.assertIsNone(self.store.take())
        self.store.update(job["id"], nextAttempt=0)
        self.kikoeru.scanned = True
        self.assertEqual(self.process(self.store.take())["state"], "completed")
        self.assertEqual(len(self.remote.requests), downloads)

    def test_truncated_response_resumes_from_disk_with_validator(self):
        self.remote.scripted[CDN + "/readme"] = [Response(b"he", headers={"Content-Length": "5", "ETag": '"v1"'}, error=requests.ConnectionError("private signed URL"))]
        job = self.process()
        self.assertEqual(job["state"], "completed", job["error"])
        readme_requests = [headers for url, headers in self.remote.requests if url == CDN + "/readme"]
        self.assertEqual(readme_requests[1]["Range"], "bytes=2-")
        self.assertEqual((self.config.library / "RJ123456/说明.txt").read_bytes(), b"hello")

    def test_interrupted_full_response_to_if_range_never_reuses_the_old_prefix(self):
        key = self.job()["id"]
        url = CDN + "/readme"
        self.remote.scripted[url] = [
            Response(b"he", headers={"Content-Length": "5", "ETag": '"old"'},
                     callback=lambda: self.store.pause(key)),
            Response(b"world", headers={"ETag": '"v1"'})]
        self.worker.process(key)
        self.store.retry(key)
        persist = self.worker.progress
        def stop_after_validator(job_id, files):
            persist(job_id, files)
            if files[1]["validator"] == '"v1"':
                raise SystemExit("simulated interruption")
        with patch.object(self.worker, "progress", side_effect=stop_after_validator), self.assertRaises(SystemExit):
            self.worker.process(key)
        self.remote.content[url] = b"world"
        self.store.close()
        self.store = Store(self.config.data / "jobs.sqlite3")
        self.worker.store = self.store
        self.assertEqual(self.process(self.store.take())["state"], "completed")
        self.assertEqual((self.config.library / "RJ123456/说明.txt").read_bytes(), b"world")
        requests_for_file = [headers for address, headers in self.remote.requests if address == url]
        self.assertEqual(requests_for_file[1]["If-Range"], '"old"')
        self.assertNotIn("Range", requests_for_file[2])

    def test_hash_mismatch_never_publishes_or_completes(self):
        self.remote.content[CDN + "/audio"] = b"xxxx"
        job = self.process()
        self.assertEqual(job["state"], "failed")
        self.assertIn("校验", job["error"])
        self.assertFalse((self.config.library / "RJ123456").exists())
        self.assertEqual(self.kikoeru.scan_calls, 0)

    def test_wrong_content_length_never_publishes(self):
        self.remote.content[CDN + "/readme"] = b"bad"
        job = self.process()
        self.assertEqual(job["state"], "failed")
        self.assertFalse((self.config.library / "RJ123456").exists())

    def test_failed_file_count_excludes_unattempted_files_and_resets_on_retry(self):
        self.remote.scripted[CDN + "/readme"] = [Response(status=403) for _ in range(3)]
        job = self.process()
        self.assertEqual(job["state"], "failed")
        self.store.close()
        self.store = self.worker.store = Store(self.config.data / "jobs.sqlite3")
        failed = self.store.public_jobs()[0]
        self.assertEqual((failed["totalFiles"], failed["succeededFiles"], failed["failedFiles"]), (3, 1, 1))
        self.assertIsNone(failed["retryInSeconds"])
        self.assertIsNone(failed["currentFile"])
        self.assertNotIn("说明.txt", json.dumps(failed, ensure_ascii=False))
        self.assertEqual([url for url, _ in self.remote.requests], [CDN + "/audio"] + [CDN + "/readme"] * 3)

        queued = public_job(self.store.retry(job["id"]))
        self.assertEqual((queued["succeededFiles"], queued["failedFiles"]), (1, 0))
        done = public_job(self.process(self.store.take()))
        self.assertEqual((done["state"], done["succeededFiles"], done["failedFiles"]), ("completed", 3, 0))
        self.assertEqual([url for url, _ in self.remote.requests[4:]], [CDN + "/readme", CDN + "/zip"])

    def test_preflight_failure_does_not_count_as_a_file_failure(self):
        job = self.worker.prepare(self.job())
        self.kikoeru.error = DownloadError("Kikoeru 不可用")
        result = public_job(self.process(job))
        self.assertEqual((result["state"], result["succeededFiles"], result["failedFiles"]), ("failed", 0, 0))
        self.assertEqual(self.remote.requests, [])

    def test_missing_proxy_fails_closed(self):
        self.worker.config = replace(self.config, proxy_url="")
        job = self.process()
        self.assertEqual(job["state"], "failed")
        self.assertIn("代理", job["error"])
        self.assertEqual(self.remote.requests, [])
        self.assertEqual(self.kikoeru.contains_calls, 0)

    def test_kikoeru_unavailable_does_not_guess_duplicate_status(self):
        self.kikoeru.error = DownloadError("Kikoeru 不可用")
        job = self.process()
        self.assertEqual(job["state"], "failed")
        self.assertEqual(self.remote.requests, [])

    def test_pause_as_file_finishes_preserves_the_completed_file_across_restart(self):
        job = self.job()
        url = CDN + "/readme"
        self.remote.scripted[url] = [Response(b"hello", callback=lambda: self.store.pause(job["id"]))]
        paused = self.process(job)
        self.assertEqual(paused["state"], "paused")
        self.assertEqual((paused["completedFiles"], paused["downloadedBytes"]), (2, 9))
        self.assertFalse((self.config.library / job["workId"]).exists())
        self.store.close()
        self.store = self.worker.store = Store(self.config.data / "jobs.sqlite3")
        self.assertIsNone(self.store.take())
        self.store.retry(job["id"])
        self.assertEqual(self.process(self.store.take())["state"], "completed")
        self.assertEqual([u for u, _ in self.remote.requests].count(url), 1)

    def interrupt_staged_move(self, *, after=True):
        self.remote.nodes = self.remote.nodes[:1]
        job = self.job()
        move = SafeTree.move

        def interrupt(tree, src, dst):
            if after:
                move(tree, src, dst)
            raise SystemExit("interrupted before the completed-file checkpoint")

        with patch.object(SafeTree, "move", interrupt), self.assertRaises(SystemExit):
            self.worker.process(job["id"])
        self.store.close()
        self.store = self.worker.store = Store(self.config.data / "jobs.sqlite3")
        self.assertEqual(self.store.get(job["id"])["completedFiles"], 0)
        return self.config.staging / job["id"] / "payload/音频/01.wav"

    def test_restart_after_staged_move_verifies_file_without_another_download(self):
        self.assertEqual(self.interrupt_staged_move().read_bytes(), b"abcd")
        with patch.object(self.remote, "get", side_effect=requests.ConnectionError()):
            restored = self.process(self.store.take())
        self.assertEqual(restored["state"], "completed", restored["error"])
        self.assertEqual((restored["completedFiles"], restored["downloadedBytes"]), (1, 4))
        self.assertEqual((self.config.library / "RJ123456/音频/01.wav").read_bytes(), b"abcd")

    def test_restart_uses_the_verified_length_for_a_lengthless_transfer(self):
        del self.remote.nodes[0]["children"][0]["size"]
        packet = Response(b"abcd")
        del packet.headers["Content-Length"]
        self.remote.scripted[CDN + "/audio"] = [packet]
        self.interrupt_staged_move()
        restored = self.process(self.store.take())
        self.assertEqual((restored["state"], restored["totalBytes"]), ("completed", 4))
        self.assertEqual(len(self.remote.requests), 1)

    def test_public_total_waits_for_all_file_sizes_without_losing_partial_progress(self):
        del self.remote.nodes[2]["size"]
        preview = self.worker.preview("RJ123456", API)
        self.assertEqual((preview["totalBytes"], preview["unknownSizeFiles"]), (9, 1))
        job = self.worker.prepare(self.job())
        self.assertEqual(public_job(job)["totalBytes"], 0)
        self.assertEqual(job["totalBytes"], 9)
        url = CDN + "/zip"
        self.remote.scripted[url] = [Response(status=503) for _ in range(3)]
        failed = self.process(job)
        self.assertEqual((failed["state"], failed["totalBytes"]), ("failed", 9))
        partial = self.store.public_jobs()[0]
        self.assertEqual((partial["downloadedBytes"], partial["totalBytes"], partial["completedFiles"]), (9, 0, 2))

        totals = []
        self.remote.scripted[url] = [Response(b"zip", callback=lambda: totals.append(self.store.public_jobs()[0]["totalBytes"]))]
        done = public_job(self.process(self.store.retry(job["id"])))
        self.assertEqual(totals, [12])
        self.assertEqual((done["state"], done["downloadedBytes"], done["totalBytes"]), ("completed", 12, 12))

    def test_recovered_file_still_obeys_the_current_storage_limit(self):
        staged = self.interrupt_staged_move()
        self.worker.config = replace(self.config, max_work_bytes=3)
        result = self.process(self.store.take())
        self.assertEqual(result["state"], "failed")
        self.assertIn("容量", result["error"])
        self.assertEqual(staged.read_bytes(), b"abcd")
        self.assertFalse((self.config.library / "RJ123456").exists())

    def test_restart_with_a_complete_part_needs_no_second_copy_of_the_file(self):
        track = self.remote.nodes[0]["children"][0]
        del track["sha256"]
        track["md5"] = hashlib.md5(b"abcd").hexdigest()
        self.assertFalse(self.interrupt_staged_move(after=False).exists())
        job = self.store.find_work("RJ123456")
        self.store.pause(job["id"])
        self.store.retry(job["id"])
        capacity = shutil.disk_usage(self.config.staging)._replace(free=1)
        with patch("shutil.disk_usage", return_value=capacity):
            restored = self.process(self.store.take())
        self.assertEqual(restored["state"], "completed", restored["error"])
        self.assertEqual(self.remote.requests, [(CDN + "/audio", {})])

    def test_offline_retry_finds_the_staged_middle_file_even_after_current_file_is_cleared(self):
        self.remote.nodes[1]["sha256"] = hashlib.sha256(b"hello").hexdigest()
        job = self.job()
        move = SafeTree.move

        def interrupt(tree, src, dst):
            move(tree, src, dst)
            if dst == "payload/说明.txt":
                raise SystemExit("completed the second file before the job checkpoint")

        with patch.object(SafeTree, "move", interrupt), self.assertRaises(SystemExit):
            self.worker.process(job["id"])
        self.store.close()
        self.store = self.worker.store = Store(self.config.data / "jobs.sqlite3")
        with patch.object(self.kikoeru, "contains", side_effect=RetryableDownloadError("暂时离线。")):
            failed = self.process(self.store.take())
        self.assertEqual(failed["state"], "failed")
        self.assertIsNone(failed["currentFile"])
        self.store.retry(job["id"])
        # The first two files are already on disk. Only the last three bytes need space.
        capacity = shutil.disk_usage(self.config.staging)._replace(free=3)
        with patch("shutil.disk_usage", return_value=capacity):
            restored = self.process(self.store.take())
        self.assertEqual(restored["state"], "completed", restored["error"])
        self.assertEqual((restored["completedFiles"], restored["downloadedBytes"]), (3, 12))
        self.assertEqual([url for url, _ in self.remote.requests], [CDN + path for path in ("/audio", "/readme", "/zip")])
        self.assertEqual((self.config.library / "RJ123456/说明.txt").read_bytes(), b"hello")

    def test_restart_does_not_trust_staged_file_size_alone(self):
        self.interrupt_staged_move().write_bytes(b"oops")
        self.assertEqual(self.process(self.store.take())["state"], "completed")
        self.assertEqual(len(self.remote.requests), 2)
        self.assertEqual((self.config.library / "RJ123456/音频/01.wav").read_bytes(), b"abcd")

    def test_restart_counts_uncheckpointed_part_bytes_before_reserving_space(self):
        self.remote.nodes = self.remote.nodes[:1]
        job = self.job()
        url = CDN + "/audio"

        def interrupt():
            raise SystemExit("three bytes reached disk before the periodic checkpoint")

        self.remote.scripted[url] = [
            Response(b"abc", headers={"Content-Length": "4", "ETag": '"v1"'}, callback=interrupt)
        ]
        with self.assertRaises(SystemExit):
            self.worker.process(job["id"])
        self.store.close()
        self.store = self.worker.store = Store(self.config.data / "jobs.sqlite3")
        self.assertEqual(self.store.get(job["id"])["downloadedBytes"], 0)
        capacity = shutil.disk_usage(self.config.staging)._replace(free=1)
        with patch("shutil.disk_usage", return_value=capacity):
            restored = self.process(self.store.take())
        self.assertEqual(restored["state"], "completed", restored["error"])
        self.assertEqual(self.remote.requests[-1], (url, {"Range": "bytes=3-", "If-Range": '"v1"'}))
        self.assertEqual((self.config.library / "RJ123456/音频/01.wav").read_bytes(), b"abcd")

    def test_unverified_part_can_release_space_without_becoming_a_resume_point(self):
        self.remote.nodes = self.remote.nodes[1:2]
        job = self.job()
        url = CDN + "/readme"

        def interrupt():
            raise SystemExit("no checksum was saved for this prefix")

        self.remote.scripted[url] = [
            Response(b"old", headers={"Content-Length": "5", "ETag": '"v1"'}, callback=interrupt)
        ]
        with self.assertRaises(SystemExit):
            self.worker.process(job["id"])
        self.store.close()
        self.store = self.worker.store = Store(self.config.data / "jobs.sqlite3")
        usage = shutil.disk_usage(self.config.staging)

        def available(_):
            used = sum(p.stat().st_size for p in self.config.staging.rglob("*") if p.is_file())
            return usage._replace(free=5 - used)

        self.assertEqual(available(None).free, 2)
        with patch("shutil.disk_usage", side_effect=available):
            restored = self.process(self.store.take())
        self.assertEqual(restored["state"], "completed", restored["error"])
        self.assertEqual(self.remote.requests, [(url, {}), (url, {})])
        self.assertEqual((self.config.library / "RJ123456/说明.txt").read_bytes(), b"hello")

    def test_oversize_part_is_released_before_reserving_space_for_the_next_file(self):
        self.remote.nodes = self.remote.nodes[1:3]
        job = self.worker.prepare(self.job())
        part = self.config.staging / job["id"] / part_path("说明.txt")
        part.parent.mkdir(parents=True)
        part.write_bytes(b"ignore!")
        usage = shutil.disk_usage(self.config.staging)

        def available(_):
            used = sum(p.stat().st_size for p in self.config.staging.rglob("*") if p.is_file())
            return usage._replace(free=8 - used)

        self.assertEqual(available(None).free, 1)
        with patch("shutil.disk_usage", side_effect=available):
            restored = self.process(job)
        self.assertEqual(restored["state"], "completed", restored["error"])
        self.assertEqual(self.remote.requests, [(CDN + "/readme", {}), (CDN + "/zip", {})])
        self.assertEqual((self.config.library / "RJ123456/说明.txt").read_bytes(), b"hello")
        self.assertEqual((self.config.library / "RJ123456/附赠.zip").read_bytes(), b"zip")

    def test_restart_without_a_source_digest_refetches_unconfirmed_payload(self):
        del self.remote.nodes[0]["children"][0]["sha256"]
        self.assertEqual(self.interrupt_staged_move().read_bytes(), b"abcd")
        self.remote.content[CDN + "/audio"] = b"next"
        self.assertEqual(self.process(self.store.take())["state"], "completed")
        self.assertEqual(len(self.remote.requests), 2)
        self.assertEqual((self.config.library / "RJ123456/音频/01.wav").read_bytes(), b"next")

    def test_resume_verifies_complete_part_before_requesting_a_range_past_eof(self):
        self.remote.nodes = self.remote.nodes[:1]
        job = self.job()
        url = CDN + "/audio"
        self.remote.scripted[url] = [
            Response(b"abcd", callback=lambda: self.store.pause(job["id"])),
            Response(status=416), Response(status=503), Response(status=503)]
        paused = self.process(job)
        self.assertEqual((paused["state"], paused["completedFiles"], paused["downloadedBytes"]), ("paused", 0, 4))
        self.store.close()
        self.store = self.worker.store = Store(self.config.data / "jobs.sqlite3")
        self.store.retry(job["id"])
        self.assertEqual(self.process(self.store.take())["state"], "completed")
        self.assertEqual(self.remote.requests, [(url, {})])
        self.assertEqual((self.config.library / job["workId"] / "音频/01.wav").read_bytes(), b"abcd")

    def test_full_part_with_wrong_digest_is_replaced_from_the_start(self):
        self.remote.nodes = self.remote.nodes[:1]
        job = self.job()
        url = CDN + "/audio"
        self.remote.scripted[url] = [Response(b"oops", callback=lambda: self.store.pause(job["id"]))]
        self.assertEqual(self.process(job)["state"], "paused")
        self.store.retry(job["id"])
        self.assertEqual(self.process(self.store.take())["state"], "completed")
        self.assertEqual(self.remote.requests, [(url, {}), (url, {})])
        self.assertEqual((self.config.library / job["workId"] / "音频/01.wav").read_bytes(), b"abcd")

    def test_interruption_before_next_checkpoint_keeps_actual_byte_count(self):
        url = CDN + "/audio"
        self.remote.scripted[url] = [
            Response(b"a", headers={"ETag": '"v1"', "Content-Length": "4"}, error=requests.ConnectionError()),
            Response(b"b", status=206, headers={"ETag": '"v1"', "Content-Length": "3", "Content-Range": "bytes 1-3/4"},
                     error=requests.ConnectionError()),
            Response(b"c", status=206, headers={"ETag": '"v1"', "Content-Length": "2", "Content-Range": "bytes 2-3/4"},
                     error=requests.ConnectionError())]
        with patch("nas_downloader.worker.time.monotonic", return_value=0):
            failed = self.process()
        self.assertEqual((failed["state"], failed["autoRetry"]), ("failed", True))
        self.assertEqual((failed["downloadedBytes"], failed["files"][0]["partialBytes"]), (3, 3))
        self.store.close()
        self.store = self.worker.store = Store(self.config.data / "jobs.sqlite3")
        self.store.update(failed["id"], nextAttempt=0)
        self.assertEqual(self.process(self.store.take())["state"], "completed")
        self.assertEqual(self.remote.requests[3][1]["Range"], "bytes=3-")

    def test_repair_reconciles_missing_or_changed_staging_before_network_access(self):
        url = CDN + "/readme"
        cases = [(b"hello", None, False), (b"hello", b"wrong", False), (b"hel", None, False),
                 (b"hel", b"X", False), (b"hel", b"ZZZ", False), (b"hel", b"heXX", False), (b"hel", b"h", True)]
        for number, (body, replacement, has_digest) in enumerate(cases, 123456):
            with self.subTest(body=body, replacement=replacement, has_digest=has_digest):
                self.remote.metadata["id"] = number
                if has_digest:
                    self.remote.nodes[1]["sha256"] = hashlib.sha256(b"hello").hexdigest()
                job = self.store.create(f"RJ{number}", API)
                key = job["id"]
                self.remote.scripted[url] = [
                    Response(body, headers={"Content-Length": "5", "ETag": '"v1"'}, callback=lambda: self.store.pause(key))]
                self.assertEqual(self.process(job)["state"], "paused")
                root = self.config.staging / key
                target = root / "payload/说明.txt" if body == b"hello" else next((root / "parts").iterdir())
                if replacement is None:
                    target.unlink()
                else:
                    target.write_bytes(replacement)
                seen = []

                def offline(url, headers):
                    current = self.store.get(key)
                    seen.append((current["completedFiles"], current["downloadedBytes"], headers.get("Range")))
                    return Response(status=503)

                self.store.retry(key)
                with patch.object(self.remote, "get", side_effect=offline):
                    self.assertEqual(self.process(self.store.take())["state"], "failed")
                total, expected_range = (5, "bytes=1-") if has_digest else (4, None)
                self.assertEqual(seen, [(1, total, expected_range)] * 3)
                self.store.close()
                self.store = self.worker.store = Store(self.config.data / "jobs.sqlite3")
                restored = self.store.get(key)
                self.assertEqual((restored["completedFiles"], restored["downloadedBytes"]), (1, total))
                self.store.retry(key)
                self.assertEqual(self.process(self.store.take())["state"], "completed")
                self.assertEqual((self.config.library / job["workId"] / "说明.txt").read_bytes(), b"hello")

    def test_recheck_prefix_if_file_changes_during_range_request(self):
        self.remote.nodes = [self.remote.nodes[1]]
        job = self.job()
        url = CDN + "/readme"
        self.remote.scripted[url] = [
            Response(b"hel", headers={"Content-Length": "5", "ETag": '"v1"'}, callback=lambda: self.store.pause(job["id"]))]
        self.assertEqual(self.process(job)["state"], "paused")
        part = next((self.config.staging / job["id"] / "parts").iterdir())
        self.store.close()
        self.store = self.worker.store = Store(self.config.data / "jobs.sqlite3")
        self.store.retry(job["id"])
        get = self.remote.get

        def replace_while_fetching(url, headers):
            if headers.get("Range"):
                part.write_bytes(b"bad")
            return get(url, headers)

        with patch.object(self.remote, "get", side_effect=replace_while_fetching):
            self.assertEqual(self.process(self.store.take())["state"], "completed")
        self.assertEqual(self.remote.requests[1][1]["Range"], "bytes=3-")
        self.assertEqual((self.config.library / job["workId"] / "说明.txt").read_bytes(), b"hello")

    def test_stream_limit_retains_progress_of_chunks_already_saved(self):
        self.remote.nodes = self.remote.nodes[:1]
        self.remote.nodes[0]["children"][0].pop("size")
        self.worker.config = replace(self.config, max_work_bytes=3)
        response = Response()
        response.headers.clear()
        response.iter_content = lambda _: iter((b"ab", b"cd"))
        self.remote.scripted[CDN + "/audio"] = [response, Response(status=503), Response(status=503)]
        with patch("nas_downloader.worker.time.monotonic", return_value=0):
            failed = self.process()
        self.assertEqual((failed["state"], failed["downloadedBytes"]), ("failed", 2))
        part = next((self.config.staging / failed["id"] / "parts").iterdir())
        self.assertEqual(part.read_bytes(), b"ab")

    def test_discarded_range_does_not_count_as_saved_progress_during_outage(self):
        url = CDN + "/readme"
        self.remote.nodes = [self.remote.nodes[1]]
        self.remote.scripted[url] = [
            Response(b"he", headers={"Content-Length": "5", "ETag": '"old"'}, error=requests.ConnectionError()),
            Response(status=416), Response(status=503)]
        with patch("nas_downloader.worker.time.monotonic", side_effect=range(100)):
            failed = self.process()
        self.assertEqual((failed["state"], failed["autoRetry"]), ("failed", True))
        self.assertEqual(self.remote.requests[1][1]["Range"], "bytes=2-")
        self.assertNotIn("Range", self.remote.requests[2][1])
        self.assertEqual(failed["downloadedBytes"], 0)
        self.assertIsNone(failed["files"][0]["validator"])

    def test_pause_keeps_partial_and_retry_completes(self):
        job = self.job()
        self.remote.scripted[CDN + "/readme"] = [Response(b"he", headers={"Content-Length": "5", "ETag": '"v1"'}, callback=lambda: self.store.pause(job["id"]))]
        result = self.process(job)
        self.assertEqual(result["state"], "paused")
        self.assertFalse((self.config.library / "RJ123456").exists())
        self.store.retry(job["id"])
        result = self.process(job)
        self.assertEqual(result["state"], "completed", result["error"])

    def test_failed_transport_never_exposes_exception_url_or_credentials(self):
        self.remote.scripted[CDN + "/audio"] = [Response(b"", headers={"Content-Length": "4"}, error=requests.ConnectionError("https://secret:password@proxy/?token=SECRET")) for _ in range(3)]
        job = self.process()
        self.assertEqual(job["state"], "failed")
        self.assertNotIn("SECRET", job["error"])
        self.assertNotIn("password", json.dumps(public_job(job)))

    def test_network_recovers_automatically_without_manual_retry(self):
        self.remote.scripted[CDN + "/audio"] = [Response(b"", headers={"Content-Length": "4"}, error=requests.ConnectionError("offline")) for _ in range(3)]
        job = self.process()
        self.assertEqual(job["state"], "failed")
        self.assertTrue(job["autoRetry"])
        self.assertEqual(public_job(job)["failedFiles"], 1)
        self.assertIn("自动重试", job["error"])
        with patch("nas_downloader.store.time.time", return_value=job["nextAttempt"] - 20.2):
            self.assertEqual(public_job(job)["retryInSeconds"], 21)
        self.assertIsNone(self.store.take())
        self.store.update(job["id"], nextAttempt=0)
        taken = self.store.take()
        self.assertEqual(taken["id"], job["id"])
        self.assertEqual(public_job(taken)["failedFiles"], 0)
        self.worker.process(taken["id"])
        self.assertEqual(self.store.get(job["id"])["state"], "completed")

    def test_user_pause_prevents_automatic_network_recovery(self):
        self.remote.scripted[CDN + "/audio"] = [Response(b"", headers={"Content-Length": "4"}, error=requests.ConnectionError("offline")) for _ in range(3)]
        job = self.process()
        self.store.pause(job["id"])
        self.store.update(job["id"], nextAttempt=0)
        self.assertIsNone(self.store.take())
        self.assertEqual(self.store.get(job["id"])["state"], "paused")

    def test_permanent_upstream_rejection_requires_manual_retry(self):
        self.remote.scripted[CDN + "/audio"] = [Response(status=403) for _ in range(3)]
        job = self.process()
        self.assertEqual(job["state"], "failed")
        self.assertFalse(job["autoRetry"])
        self.assertIsNone(public_job(job)["retryInSeconds"])
        self.store.update(job["id"], nextAttempt=0)
        self.assertIsNone(self.store.take())

    def test_pause_cleanup_and_simultaneous_resume_cannot_leave_stuck_job(self):
        job = self.job()
        self.store.pause(job["id"])
        snapshot_taken = threading.Event()
        release_snapshot = threading.Event()
        retry_done = threading.Event()
        real_get = self.store.get
        intercepted = False
        def controlled_get(job_id):
            nonlocal intercepted
            result = real_get(job_id)
            if threading.current_thread().name == "pause-race-worker" and not intercepted:
                intercepted = True
                snapshot_taken.set()
                release_snapshot.wait(2)
            return result
        def resume():
            self.store.retry(job["id"])
            retry_done.set()
        with patch.object(self.worker, "process_job", side_effect=Paused()), patch.object(self.store, "get", side_effect=controlled_get):
            active = threading.Thread(target=self.worker.process, args=(job["id"],), name="pause-race-worker")
            active.start()
            self.assertTrue(snapshot_taken.wait(1))
            retry = threading.Thread(target=resume)
            retry.start()
            # Formerly retry could finish here, then stale cleanup overwrote queued with paused.
            retry_done.wait(0.05)
            release_snapshot.set()
            active.join(2)
            retry.join(2)
        self.assertFalse(active.is_alive())
        self.assertFalse(retry.is_alive())
        result = self.store.get(job["id"])
        self.assertEqual(result["state"], "queued")
        self.assertFalse(result["pauseRequested"])


@unittest.skipUnless(os.name == "posix", "Archive migration requires POSIX SafeTree and directory fsync")
class OriginalArchiveTests(Base):
    def legacy_staged_job(self):
        job = self.worker.prepare(self.job())
        payload = self.config.staging / job["id"] / "payload"
        payload.mkdir(parents=True)
        for relative in job["directories"]:
            (payload / relative).mkdir(parents=True, exist_ok=True)
        files = job["files"]
        files.append({"path": ".kuma-source/mainCoverUrl.jpg", "url": CDN + "/cover?signature=PRIVATE",
                      "size": None, "digest": None, "sha256": None, "done": False, "validator": None, "partialBytes": 0})
        for item in files:
            data = self.remote.content[item["url"]]
            target = payload / item["path"]
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
            item.update(size=len(data), sha256=hashlib.sha256(data).hexdigest(), done=True, partialBytes=len(data))
        (payload / ".kuma-source/work.json").write_text(json.dumps(redacted_metadata(self.remote.metadata)))
        (payload / ".kuma-source/manifest.json").write_text(json.dumps({"workId": job["workId"], "files": files}))
        (payload / ".kuma-import.json").write_text(json.dumps({"jobId": job["id"], "workId": job["workId"], "version": 1}))
        job = self.store.update(job["id"], files=files, metadata=self.remote.metadata, layoutVersion=1,
                                publicationIdentity=None, totalFiles=4, completedFiles=4,
                                totalBytes=15, downloadedBytes=15)
        return job, payload

    def test_original_cover_subtitles_and_former_reserved_paths_are_kept(self):
        original_files = [
            ("cover.jpg", b"original image"), ("字幕.vtt", b"original subtitle"),
            (".kuma-import.json", b"original metadata"),
        ]
        for index, (name, data) in enumerate(original_files):
            url = CDN + f"/original-{index}"
            self.remote.content[url] = data
            self.remote.nodes.append({"type": "other", "title": name, "size": len(data), "mediaDownloadUrl": url})
        children = []
        for index, name in enumerate(("work.json", "manifest.json", "mainCoverUrl.jpg")):
            data, url = ("original " + name).encode(), CDN + f"/original-source-{index}"
            self.remote.content[url] = data
            children.append({"type": "other", "title": name, "size": len(data), "mediaDownloadUrl": url})
        self.remote.nodes.append({"type": "folder", "title": ".kuma-source", "children": children})
        job = self.process()
        self.assertEqual(job["state"], "completed", job["error"])
        final = self.config.library / "RJ123456"
        for name, data in original_files:
            self.assertEqual((final / name).read_bytes(), data)
        for child in children:
            self.assertEqual((final / ".kuma-source" / child["title"]).read_bytes(), self.remote.content[child["mediaDownloadUrl"]])
        self.assertEqual(job["totalFiles"], 9)
        self.assertNotIn(CDN + "/cover?signature=PRIVATE", [url for url, _ in self.remote.requests])

    def test_original_dot_kuma_source_can_itself_be_a_regular_file(self):
        self.remote.nodes.append({"type": "other", "title": ".kuma-source", "size": 5, "mediaDownloadUrl": CDN + "/readme"})
        job = self.process()
        self.assertEqual(job["state"], "completed", job["error"])
        self.assertEqual((self.config.library / "RJ123456/.kuma-source").read_bytes(), b"hello")

    def test_replaced_published_directory_cannot_be_recovered_by_matching_bytes(self):
        self.kikoeru.scanned = False
        job = self.process()
        final = self.config.library / "RJ123456"
        previous = self.root / "previous"
        final.rename(previous)
        shutil.copytree(previous, final)
        self.kikoeru.scanned = True
        result = self.process(job)
        self.assertEqual(result["state"], "scan_pending")
        self.assertIn("身份", result["error"])
        self.assertEqual(self.kikoeru.scan_calls, 1)
        self.assertEqual((final / "音频/01.wav").read_bytes(), b"abcd")

    def test_published_hash_mismatch_stops_scan_confirmation(self):
        self.kikoeru.scanned = False
        job = self.process()
        target = self.config.library / "RJ123456/音频/01.wav"
        target.write_bytes(b"xxxx")
        self.kikoeru.scanned = True
        result = self.process(job)
        self.assertEqual(result["state"], "scan_pending")
        self.assertIn("完整性", result["error"])
        self.assertEqual(self.kikoeru.scan_calls, 1)
        self.assertEqual(target.read_bytes(), b"xxxx")
        self.store.update(job["id"], nextAttempt=0)
        self.store.close()
        self.store = Store(self.config.data / "jobs.sqlite3")
        self.worker.store = self.store
        self.assertIsNone(self.store.take(), "persistent corruption should wait for manual repair")
        self.assertNotIn("scanRequiresAction", public_job(result))
        target.write_bytes(b"abcd")
        self.store.retry(job["id"])
        self.assertEqual(self.process(self.store.take())["state"], "completed")

    def test_unexpected_extra_file_blocks_confirmation_without_deletion(self):
        self.kikoeru.scanned = False
        job = self.process()
        extra = self.config.library / "RJ123456/user-note.txt"
        extra.write_text("preserve")
        self.kikoeru.scanned = True
        result = self.process(job)
        self.assertEqual(result["state"], "scan_pending")
        self.assertEqual(extra.read_text(), "preserve")
        self.assertEqual(self.kikoeru.scan_calls, 1)

    def test_legacy_unpublished_job_removes_only_derived_files_after_original_checks(self):
        job, payload = self.legacy_staged_job()
        result = self.process(job)
        self.assertEqual(result["state"], "completed", result["error"])
        self.assertEqual(result["layoutVersion"], 2)
        self.assertEqual(result["totalFiles"], 3)
        self.assertEqual(result["completedFiles"], 3)
        self.assertEqual(result["totalBytes"], 12)
        self.assertEqual(self.remote.requests, [])
        final = self.config.library / "RJ123456"
        self.assertFalse((final / ".kuma-source").exists())
        self.assertFalse((final / ".kuma-import.json").exists())
        self.assertEqual((final / "音频/01.wav").read_bytes(), b"abcd")

    def test_legacy_upgrade_verifies_a_staged_file_even_if_its_media_url_changed(self):
        job, _ = self.legacy_staged_job()
        track = self.remote.nodes[0]["children"][0]
        track["mediaDownloadUrl"] += "?updated=1"
        self.remote.content[track["mediaDownloadUrl"]] = b"abcd"
        capacity = shutil.disk_usage(self.config.staging)._replace(free=0)
        with patch("shutil.disk_usage", return_value=capacity):
            result = self.process(job)
        self.assertEqual(result["state"], "completed", result["error"])
        self.assertEqual(result["layoutVersion"], 2)
        self.assertEqual(self.remote.requests, [])
        self.assertEqual((self.config.library / "RJ123456/音频/01.wav").read_bytes(), b"abcd")

    def test_legacy_upgrade_with_all_urls_changed_refetches_only_unconfirmed_files(self):
        self.remote.nodes[1]["md5"] = hashlib.md5(b"hello").hexdigest()
        job, _ = self.legacy_staged_job()
        for node in (self.remote.nodes[0]["children"][0], *self.remote.nodes[1:3]):
            old = node["mediaDownloadUrl"]
            new = node["mediaDownloadUrl"] = old + "?new=1"
            self.remote.content[new] = self.remote.content[old]
        self.remote.content[CDN + "/zip?new=1"] = b"new"
        capacity = shutil.disk_usage(self.config.staging)._replace(free=3)
        with patch("shutil.disk_usage", return_value=capacity):
            result = self.process(job)
        self.assertEqual(result["state"], "completed", result["error"])
        self.assertEqual(self.remote.requests, [(CDN + "/zip?new=1", {})])
        self.assertEqual((self.config.library / "RJ123456/附赠.zip").read_bytes(), b"new")

    def test_legacy_pause_keeps_an_unrecorded_file_after_an_earlier_url_changes(self):
        del self.remote.nodes[0]["children"][0]["sha256"]
        self.remote.nodes[2]["sha256"] = hashlib.sha256(b"zip").hexdigest()
        job, _ = self.legacy_staged_job()
        job["files"][2].update(done=False, partialBytes=0, sha256=None)
        self.store.update(job["id"], files=job["files"], currentFile="附赠.zip",
                          completedFiles=3, downloadedBytes=12)
        self.store.pause(job["id"])
        self.store.retry(job["id"])
        self.remote.nodes[0]["children"][0]["mediaDownloadUrl"] = CDN + "/new.wav"
        self.remote.content[CDN + "/new.wav"] = b"next"
        capacity = shutil.disk_usage(self.config.staging)._replace(free=4)
        with patch("shutil.disk_usage", return_value=capacity):
            result = self.process(self.store.take())
        self.assertEqual(result["state"], "completed", result["error"])
        self.assertEqual(self.remote.requests, [(CDN + "/new.wav", {})])
        self.assertEqual((self.config.library / "RJ123456/音频/01.wav").read_bytes(), b"next")

    def test_legacy_cleanup_keeps_new_original_same_named_files(self):
        job, payload = self.legacy_staged_job()
        self.remote.nodes.append({"type": "folder", "title": ".kuma-source", "children": [
            {"type": "text", "title": "work.json", "size": 5, "mediaDownloadUrl": CDN + "/readme"},
            {"type": "image", "title": "mainCoverUrl.jpg", "size": 3, "mediaDownloadUrl": CDN + "/zip"},
        ]})
        self.remote.nodes.append({"type": "text", "title": ".kuma-import.json", "size": 5, "mediaDownloadUrl": CDN + "/readme"})
        result = self.process(job)
        self.assertEqual(result["state"], "completed", result["error"])
        final = self.config.library / "RJ123456"
        self.assertEqual((final / ".kuma-source/work.json").read_bytes(), b"hello")
        self.assertEqual((final / ".kuma-source/mainCoverUrl.jpg").read_bytes(), b"zip")
        self.assertEqual((final / ".kuma-import.json").read_bytes(), b"hello")
        self.assertFalse((final / ".kuma-source/manifest.json").exists())
        self.assertEqual(result["totalFiles"], 6)

    def test_legacy_unknown_file_is_preserved_and_blocks_publication_before_cleanup(self):
        job, payload = self.legacy_staged_job()
        unknown = payload / ".kuma-source/user-note.txt"
        unknown.write_text("keep")
        result = self.process(job)
        self.assertEqual(result["state"], "failed")
        self.assertEqual(unknown.read_text(), "keep")
        self.assertTrue((payload / ".kuma-source/mainCoverUrl.jpg").exists())
        self.assertTrue((payload / ".kuma-import.json").exists())
        self.assertFalse((self.config.library / "RJ123456").exists())

    def test_legacy_cleanup_keeps_original_directories_named_like_auxiliary_files(self):
        job, payload = self.legacy_staged_job()
        for relative in (".kuma-source/work.json", ".kuma-import.json"):
            (payload / relative).unlink()
            (payload / relative).mkdir()
        self.remote.nodes.extend([
            {"type": "folder", "title": ".kuma-source", "children": [
                {"type": "folder", "title": "work.json", "children": []},
            ]},
            {"type": "folder", "title": ".kuma-import.json", "children": []},
        ])
        result = self.process(job)
        self.assertEqual(result["state"], "completed", result["error"])
        final = self.config.library / "RJ123456"
        self.assertTrue((final / ".kuma-source/work.json").is_dir())
        self.assertTrue((final / ".kuma-import.json").is_dir())
        self.assertFalse((final / ".kuma-source/manifest.json").exists())
        self.assertFalse((final / ".kuma-source/mainCoverUrl.jpg").exists())
        self.assertEqual(self.remote.requests, [])

    def test_failed_original_repair_keeps_legacy_artifacts_and_never_publishes(self):
        job, payload = self.legacy_staged_job()
        (payload / "音频/01.wav").write_bytes(b"xxxx")
        self.remote.content[CDN + "/audio"] = b"xxxx"
        result = self.process(job)
        self.assertEqual(result["state"], "failed")
        self.assertTrue((payload / ".kuma-source/mainCoverUrl.jpg").exists())
        self.assertTrue((payload / ".kuma-import.json").exists())
        self.assertFalse((self.config.library / "RJ123456").exists())

    def test_legacy_published_job_recovers_without_deleting_its_existing_artifacts(self):
        job, payload = self.legacy_staged_job()
        final = self.config.library / "RJ123456"
        rename_noreplace(payload, final)
        self.store.update(job["id"], state="scan_pending", committed=True)
        result = self.process(job)
        self.assertEqual(result["state"], "completed", result["error"])
        self.assertEqual(result["layoutVersion"], 1)
        self.assertTrue((final / ".kuma-import.json").exists())
        self.assertTrue((final / ".kuma-source/mainCoverUrl.jpg").exists())
        self.assertIsNotNone(result["publicationIdentity"])
        self.assertEqual(self.remote.requests, [])

    def test_legacy_marker_is_not_enough_when_original_file_is_corrupt(self):
        job, payload = self.legacy_staged_job()
        final = self.config.library / "RJ123456"
        rename_noreplace(payload, final)
        (final / "音频/01.wav").write_bytes(b"xxxx")
        self.store.update(job["id"], state="scan_pending", committed=True)
        result = self.process(job)
        self.assertEqual(result["state"], "scan_pending")
        self.assertIn("完整性", result["error"])
        self.assertEqual(self.kikoeru.scan_calls, 0)


class StateAndTransportTests(Base):
    def test_no_guessed_counts_without_a_manifest_or_legacy_failure_details(self):
        job = self.job()
        self.assertNotIn("succeededFiles", public_job(job))
        self.assertNotIn("failedFiles", public_job(job))
        job.update(state="failed", totalFiles=3, completedFiles=1)
        self.assertEqual(public_job(job)["succeededFiles"], 1)
        self.assertNotIn("failedFiles", public_job(job))

    def test_older_service_update_invalidates_progress_when_reupgrading(self):
        job = self.worker.prepare(self.job())
        key = job["id"]
        self.store.update(key, state="downloading")
        self.store.checkpoint_transfer(key, 0, 2)
        self.assertEqual(self.store.get(key)["downloadedBytes"], 2)
        self.store.close()
        # Simulate rollback after a crash. The old writer only updates jobs.value.
        path = self.config.data / "jobs.sqlite3"
        legacy = sqlite3.connect(path)
        try:
            for item in job["files"]:
                item.update(done=True, partialBytes=item["size"])
            job.update(state="completed", completedFiles=job["totalFiles"], downloadedBytes=job["totalBytes"])
            legacy.execute("UPDATE jobs SET value=? WHERE id=?", (json.dumps(job), key))
            legacy.commit()
        finally:
            legacy.close()
        self.store = Store(path)
        restored = self.store.get(key)
        self.assertEqual((restored["state"], restored["downloadedBytes"]), ("completed", job["totalBytes"]))
        self.assertEqual(restored["files"][0]["partialBytes"], job["files"][0]["size"])
        self.assertEqual(self.store.db.execute("SELECT COUNT(*) FROM transfer_progress").fetchone()[0], 0)

    def test_public_scan_delay_distinguishes_due_waiting_and_manual_retry(self):
        job = self.job()
        self.assertNotIn("retryInSeconds", public_job(job))
        job.update(state="scan_pending", committed=True)
        self.assertEqual(public_job(job)["retryInSeconds"], 0)
        job.update(nextAttempt=200.5)
        with patch("nas_downloader.store.time.time", return_value=100):
            self.assertEqual(public_job(job)["retryInSeconds"], 101)
        job.update(scanRequiresAction=True)
        self.assertIsNone(public_job(job)["retryInSeconds"])

    def test_chunk_checks_and_checkpoints_skip_manifest_and_survive_restart(self):
        job = self.worker.prepare(self.job())
        key = job["id"]
        self.store.update(key, state="downloading")
        with patch("nas_downloader.store.json.loads", side_effect=AssertionError("read whole manifest")), \
             patch("nas_downloader.store.json.dumps", side_effect=AssertionError("rewrote whole manifest")):
            self.worker.cancel_check(key)
            self.store.checkpoint_transfer(key, 1, 2)
            self.store.checkpoint_transfer(key, 1, 3)
        self.assertEqual(self.store.public_jobs()[0]["downloadedBytes"], 3)
        self.assertEqual(self.store.get(key)["files"][1]["partialBytes"], 3)
        self.store.close()
        self.store = Store(self.config.data / "jobs.sqlite3")
        self.worker.store = self.store
        restored = self.store.get(key)
        self.assertEqual((restored["state"], restored["downloadedBytes"]), ("queued", 3))
        self.assertEqual(self.store.db.execute("SELECT COUNT(*) FROM transfer_progress").fetchone()[0], 0)
        self.assertEqual(self.store.db.execute("PRAGMA synchronous").fetchone()[0], 2)
        self.store.pause(key)
        self.store.close()
        self.store = Store(self.config.data / "jobs.sqlite3")
        self.worker.store = self.store
        with self.assertRaises(Paused):
            self.worker.cancel_check(key)
        self.store.retry(key)
        self.worker.cancel_check(key)
        self.assertEqual(self.store.get(key)["downloadedBytes"], 3)

    @unittest.skipUnless(os.name == "posix", "Full publication requires POSIX SafeTree and atomic no-replace rename")
    def test_pausing_after_chunk_keeps_progress_in_the_complete_checkpoint(self):
        key = self.job()["id"]
        def pause():
            self.assertEqual(self.store.public_jobs()[0]["downloadedBytes"], 2)
            self.store.pause(key)
        self.remote.scripted[CDN + "/audio"] = [
            Response(b"ab", headers={"Content-Length": "4", "ETag": '"v1"'}, callback=pause)]
        with patch("nas_downloader.worker.time.monotonic", side_effect=range(100)):
            self.worker.process(key)
        job = self.store.get(key)
        self.assertEqual((job["state"], job["downloadedBytes"], job["files"][0]["partialBytes"]), ("paused", 2, 2))
        self.store.retry(key)
        self.assertEqual(self.process(job)["state"], "completed")
        self.assertEqual(self.remote.requests[1][1]["Range"], "bytes=2-")

    def test_due_scan_gets_a_turn_even_if_queued_rows_were_inserted_first(self):
        first, second, retry = [self.store.create(code, API) for code in ("RJ123456", "RJ123457", "RJ123458")]
        self.store.update(retry["id"], committed=True, state="scan_pending")
        for expected in (first, retry, second):
            taken = self.store.take()
            self.assertEqual(taken["id"], expected["id"])
            self.store.update(taken["id"], state="completed")

    def test_polling_and_scheduling_do_not_collect_all_private_manifests(self):
        first = self.job()
        second = self.store.create("RJ123457", API)
        self.store.update(first["id"], files=[{"url": "private"}])
        with patch.object(self.store, "all", side_effect=AssertionError("unbounded manifest list")):
            self.assertEqual(self.store.count(), 2)
            public = self.store.public_jobs()
            self.assertEqual([row["id"] for row in public], [second["id"], first["id"]])
            self.assertNotIn("files", public[-1])
            self.assertEqual(self.store.take()["id"], first["id"])

    def test_owned_worker_and_probe_sessions_close_on_exit(self):
        with patch("nas_downloader.worker.Remote") as remote, patch("nas_downloader.worker.Kikoeru") as kikoeru:
            probe = Worker(self.config, self.store)
            probe.stop.set()
            probe.run()
            probe.monitor_status()
            self.assertEqual(remote.return_value.session.close.call_count, 2)
            self.assertEqual(kikoeru.return_value.session.close.call_count, 2)

    def test_unique_queue_and_persisted_restart(self):
        first = self.job()
        self.assertEqual(self.job()["id"], first["id"])
        self.store.update(first["id"], state="downloading")
        self.store.close()
        self.store = Store(self.config.data / "jobs.sqlite3")
        self.assertEqual(self.store.get(first["id"])["state"], "queued")

    def test_public_job_has_no_private_manifest_or_tokens(self):
        job = self.job()
        self.store.update(job["id"], files=[{"url": "signed secret"}], metadata={"token": "SECRET"})
        public = public_job(self.store.get(job["id"]))
        self.assertNotIn("files", public)
        self.assertNotIn("SECRET", json.dumps(public))

    def test_kikoeru_mapped_base_path_validation(self):
        replace(self.config, kikoeru_url="https://library.example.com/kikoeru").validate()
        for host in ["192.168.1.20", "100.64.0.1", "127.0.0.1", "[::1]", "[fc00::1]", "[FDFF::2]"]:
            replace(self.config, kikoeru_url=f"http://{host}:8888").validate()
        for host in ["library.example.com", "192.0.2.24", "100.128.0.1", "[2001:db8::1]",
                     "[fbff::1]", "[fe00::1]", "[fe80::1]", "[fd::1]", "[fd00::1%25eth0]"]:
            with self.assertRaisesRegex(DownloadError, "HTTPS"):
                replace(self.config, kikoeru_url=f"http://{host}:8888").validate()
        for suffix in ["/../admin", "/%2e%2e", "/prefix%5cother", "/path?key=fixture"]:
            with self.assertRaises(DownloadError):
                replace(self.config, kikoeru_url="https://library.example.com" + suffix).validate()

    def test_explicit_direct_mode_uses_no_environment_proxy(self):
        remote = Remote(replace(self.config, allow_direct=True, proxy_url=""))
        with patch.object(remote.session, "get", return_value=Response(b"ok")):
            remote.get(API + "/media").close()
        self.assertFalse(remote.session.trust_env)
        self.assertFalse(remote.session.proxies)

    def test_remote_uses_only_explicit_proxy_and_removes_api_token_on_redirect(self):
        remote = Remote(replace(self.config, asmr_token="TOP-SECRET"))
        first = Response(status=302, headers={"Location": CDN + "/media"})
        second = Response(b"ok")
        with patch.object(remote.session, "get", side_effect=[first, second]) as get:
            result = remote.get(API + "/media")
        self.assertFalse(remote.session.trust_env)
        self.assertEqual(remote.session.proxies, {"http": self.config.proxy_url, "https": self.config.proxy_url})
        self.assertEqual(get.call_args_list[0].kwargs["headers"]["Authorization"], "Bearer TOP-SECRET")
        self.assertNotIn("Authorization", get.call_args_list[1].kwargs["headers"])
        self.assertIs(result, second)

    def test_redirect_to_private_address_is_rejected_before_request(self):
        remote = Remote(self.config)
        with patch.object(remote.session, "get", return_value=Response(status=302, headers={"Location": "http://169.254.169.254/"})) as get:
            with self.assertRaises(DownloadError):
                remote.get(CDN + "/media")
        self.assertEqual(get.call_count, 1)

    def test_kikoeru_rejects_invalid_success_body(self):
        kikoeru = Kikoeru(self.config)
        with patch.object(kikoeru, "request", return_value=Response(b'{"error":"no work"}')):
            with self.assertRaises(DownloadError):
                kikoeru.contains("RJ123456")

    def test_kikoeru_empty_success_is_absent_but_nonempty_invalid_body_fails(self):
        kikoeru = Kikoeru(self.config)
        with patch.object(kikoeru, "request", return_value=Response(b"")):
            self.assertFalse(kikoeru.contains("RJ123456"))
        for invalid in (b" ", b"null", b"[]", b"not json", b'{"id":654321}'):
            with self.subTest(body=invalid), patch.object(kikoeru, "request", return_value=Response(invalid)):
                with self.assertRaises(DownloadError):
                    kikoeru.contains("RJ123456")

    def test_kikoeru_production_500_uses_exact_search_to_confirm_absence(self):
        kikoeru = Kikoeru(self.config)
        fallback = Response(b'{"works":[],"pagination":{"currentPage":1,"pageSize":12,"totalCount":0}}')
        original = Response(b'{"error":"server error"}', status=500)
        with patch.object(kikoeru, "request", side_effect=[original, fallback]) as request:
            self.assertFalse(kikoeru.contains("RJ123456"))
        self.assertEqual(request.call_args_list[1].args[0], "/api/search/RJ123456?page=1")
        self.assertTrue(original.closed)
        self.assertTrue(fallback.closed)

    def test_kikoeru_production_500_search_can_confirm_existing_work(self):
        kikoeru = Kikoeru(self.config)
        fallback = Response(b'{"works":[{"id":123456}],"pagination":{"currentPage":1,"pageSize":12,"totalCount":1}}')
        with patch.object(kikoeru, "request", side_effect=[Response(status=500), fallback]):
            self.assertTrue(kikoeru.contains("RJ123456"))

    def test_kikoeru_generic_500_or_invalid_search_never_means_absent(self):
        invalid_results = [
            Response(b'{"error":"database unavailable"}', status=500),
            Response(b""),
            Response(b'{"works":[]}'),
            Response(b'{"works":[],"pagination":{"currentPage":1,"totalCount":1}}'),
            Response(b'{"works":[{"id":654321}],"pagination":{"currentPage":1,"totalCount":1}}'),
            Response(b'{"works":[],"pagination":{"currentPage":2,"totalCount":0}}'),
        ]
        kikoeru = Kikoeru(self.config)
        for fallback in invalid_results:
            with self.subTest(body=fallback.body), patch.object(kikoeru, "request", side_effect=[Response(status=500), fallback]):
                with self.assertRaises(DownloadError):
                    kikoeru.contains("RJ123456")

    def test_metadata_redaction_removes_nested_secrets_and_signed_urls(self):
        self.assertEqual(redacted_metadata({"token": "secret", "child": {"url": "https://u:p@host/a?secret=1#x", "password": "p"}}), {"child": {"url": "https://host/a"}})


class LoopbackServer(Server):
    def shutdown_request(self, request):
        if os.name == "nt":
            # Windows can reset an immediately closed loopback socket before the
            # client receives its response. Let the peer finish its read first;
            # this fixture changes no production handler or download behavior.
            try:
                request.settimeout(1)
                while request.recv(4096):
                    pass
            except OSError:
                pass
        super().shutdown_request(request)


class IPv6ListenerTests(Base):
    def test_explicit_ula_selects_ipv6_without_changing_the_default_listener(self):
        with patch("nas_downloader.server.ThreadingHTTPServer.__init__", return_value=None):
            for host in ("fc00::1", "fdff::2", "::1"):
                self.assertEqual(Server((host, 0), self.config, self.store, self.worker).address_family, socket.AF_INET6)
            self.assertEqual(Server(("0.0.0.0", 0), self.config, self.store, self.worker).address_family, socket.AF_INET)
            for host in ("::", "fe80::1", "2001:db8::1"):
                with self.subTest(host=host), self.assertRaises(DownloadError):
                    Server((host, 0), self.config, self.store, self.worker)

    @unittest.skipUnless(socket.has_ipv6, "IPv6 unavailable")
    def test_ipv6_loopback_http(self):
        with LoopbackServer(("::1", 0), self.config, self.store, self.worker) as server, requests.Session() as client:
            client.trust_env = False
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                url = f"http://[::1]:{server.server_port}/api/jobs"
                response = client.get(url, headers={"Authorization": "Bearer " + self.config.token}, timeout=5)
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.json(), [])
            finally:
                server.shutdown()
                thread.join()


class HttpTests(Base):
    def setUp(self):
        super().setUp()
        self.server = LoopbackServer(("127.0.0.1", 0), self.config, self.store, self.worker)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.base = "http://127.0.0.1:" + str(self.server.server_address[1])
        self.client = requests.Session()
        self.client.trust_env = False
        self.auth = {"Authorization": "Bearer " + self.config.token}

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()
        self.client.close()
        super().tearDown()

    def test_health_is_public_but_jobs_require_bearer_token(self):
        health = self.client.get(self.base + "/health")
        self.assertEqual(health.status_code, 200)
        self.assertEqual(health.json(), {"ok": True})
        self.assertNotIn(__version__, health.headers["Server"])
        self.assertEqual(self.client.get(self.base + "/api/jobs").status_code, 401)
        self.assertEqual(self.client.get(self.base + "/api/jobs", headers=self.auth).json(), [])

    def test_failures_are_limited_by_peer_across_routes_and_expire(self):
        with patch("nas_downloader.server.monotonic", return_value=1) as clock:
            self.assertEqual(self.client.get(self.base + "/api/jobs").status_code, 401)
            self.assertEqual(self.client.get(self.base + "/api/jobs", headers=self.auth).status_code, 200)
            for i in range(8):
                headers = {"X-Forwarded-For": f"192.0.2.{i+1}"}
                self.assertEqual(self.client.get(self.base + "/api/jobs", headers=headers).status_code, 401)
            clock.return_value = 11
            blocked = self.client.post(self.base + "/api/inventory")
            self.assertEqual(blocked.status_code, 429)
            self.assertEqual(blocked.headers.get("Retry-After"), "50")
            self.assertEqual(self.client.get(self.base + "/api/jobs", headers=self.auth).status_code, 429)
            self.assertIsNone(self.server.authorize("127.0.0.2", self.auth["Authorization"]))
            self.assertEqual(self.client.get(self.base + "/health").status_code, 200)
            clock.return_value = 61
            self.assertEqual(self.client.get(self.base + "/api/jobs", headers=self.auth).status_code, 200)

    def test_trusted_proxy_counts_clients_separately_and_falls_back_for_ambiguous_headers(self):
        with self.assertRaises(DownloadError):
            replace(self.config, trusted_proxy_ip="127.0.0.1, 192.0.2.1").validate()
        self.server.config = replace(self.config, trusted_proxy_ip="127.0.0.1")
        self.server.config.validate()

        def jobs(ip, valid=False):
            headers = dict(self.auth) if valid else {}
            headers["X-Forwarded-For"] = ip
            return self.client.get(self.base + "/api/jobs", headers=headers).status_code

        for _ in range(8):
            self.assertEqual(jobs("2001:db8::1"), 401)
        self.assertEqual(jobs("2001:db8:0:0::1", True), 429)
        self.assertEqual(jobs("192.0.2.2", True), 200)
        for i in range(8):
            self.assertEqual(jobs(f"192.0.2.{i+1}, 192.0.2.3"), 401)
        self.assertEqual(self.client.get(self.base + "/api/jobs").status_code, 429)
        self.assertEqual(jobs("192.0.2.2", True), 200)
        self.server.config = replace(self.config, trusted_proxy_ip="192.0.2.99")
        self.assertEqual(jobs("192.0.2.2", True), 429)

    def test_overload_limits_connections_before_thread_creation_and_recovers(self):
        self.server.connections = threading.BoundedSemaphore(1)
        with self.server.connections:
            response = self.client.get(self.base + "/health", timeout=2)
            self.assertEqual(response.status_code, 503)
            self.assertEqual(response.headers.get("Retry-After"), "2")
        self.assertEqual(self.client.get(self.base + "/health", timeout=2).status_code, 200)

    def test_exhausted_lookup_slots_reserve_capacity_for_pause(self):
        job = self.job()
        self.server.lookups = threading.BoundedSemaphore(1)
        with self.server.lookups:
            response = self.client.post(self.base + "/api/inventory", headers=self.auth, json={"workId": job["workId"]})
            self.assertEqual(response.status_code, 503)
            pause = self.client.post(self.base + f'/api/jobs/{job["id"]}/pause', headers=self.auth, json={})
            self.assertEqual(pause.json()["state"], "paused")
        self.assertEqual(self.client.post(self.base + "/api/inventory", headers=self.auth, json={"workId": job["workId"]}).status_code, 200)

    def test_enqueue_pause_retry_and_status_protocol(self):
        response = self.client.post(self.base + "/api/jobs", headers=self.auth, json={"workId": "RJ123456", "sourceUrl": API})
        self.assertEqual(response.status_code, 200)
        job = response.json()
        self.assertEqual(job["state"], "queued")
        self.assertEqual(self.client.post(self.base + f'/api/jobs/{job["id"]}/pause', headers=self.auth, json={}).json()["state"], "paused")
        self.assertEqual(self.client.post(self.base + f'/api/jobs/{job["id"]}/retry', headers=self.auth, json={}).json()["state"], "queued")
        status = self.client.get(self.base + "/api/status", headers=self.auth).json()
        self.assertEqual(set(status), {"version", "proxyConfigured", "proxyOnline", "sourceOnline", "kikoeruOnline", "libraryWritable", "freeBytes", "message"})
        self.assertEqual(status["version"], __version__)
        self.assertNotIn(self.config.token, json.dumps(status))

    def test_arbitrary_url_or_path_submission_is_rejected(self):
        for payload in ({"workId": "RJ123456", "sourceUrl": "http://127.0.0.1/private"}, {"workId": "../file", "sourceUrl": API}):
            response = self.client.post(self.base + "/api/jobs", headers=self.auth, json=payload)
            self.assertEqual(response.status_code, 400)
        self.assertEqual(self.store.all(), [])


if __name__ == "__main__":
    unittest.main()
