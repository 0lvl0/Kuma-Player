"""Synthetic metadata, temporary files and loopback HTTP only; never a real NAS."""
from __future__ import annotations

import copy
import hashlib
import http.client
import json
import os
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from pathlib import Path
from unittest.mock import Mock, patch

import requests

from nas_downloader.config import DownloadError
from nas_downloader.manifest import MAX_REQUEST_BYTES, manifest_id, select_manifest, validate_selection
from nas_downloader.safety import ManifestLimitError, check_tree_limits, work_id
from nas_downloader.store import ScopeConflict, Store, public_job
from nas_downloader.worker import Worker
from test_downloader import API, CDN, Base, FakeKikoeru, FakeRemote, LoopbackServer, Response


def variant_remote():
    paths = ["SE/MP3/01.mp3", "SE/WAV/01.wav", "SE追加/bonus.wav", "SEなし/WAV/01.wav", "説明.txt"]
    content = {CDN + "/" + str(index): bytes([index]) * (index + 3) for index in range(len(paths))}
    roots = []
    for index, path in enumerate(paths):
        children = roots
        parts = path.split("/")
        for part in parts[:-1]:
            folder = next((node for node in children if node["title"] == part), None)
            if folder is None:
                folder = {"type": "folder", "title": part, "children": []}
                children.append(folder)
            children = folder["children"]
        url = CDN + "/" + str(index)
        children.append({"type": "other", "title": parts[-1], "size": len(content[url]), "mediaDownloadUrl": url,
                         "sha256": hashlib.sha256(content[url]).hexdigest()})
    roots[0]["children"].append({"type": "folder", "title": "空目录", "children": []})
    return FakeRemote(nodes=roots, content=content)


class SelectionTests(Base):
    def test_preview_is_read_only_and_never_returns_media_urls_or_private_metadata(self):
        preview = self.worker.preview("rj00123456", API)
        self.assertEqual(preview["workId"], "RJ123456")
        self.assertEqual(preview["totalFiles"], 3)
        self.assertEqual(preview["totalBytes"], 12)
        self.assertEqual(preview["unknownSizeFiles"], 0)
        self.assertIn({"path": "空文件夹", "type": "directory", "size": None}, preview["entries"])
        self.assertRegex(preview["manifestId"], r"^[0-9a-f]{64}$")
        self.assertEqual(len(self.remote.json_requests), 2)
        self.assertEqual(self.remote.requests, [])
        self.assertEqual(self.store.all(), [])
        self.assertEqual(list(self.config.staging.iterdir()), [])
        serialized = json.dumps(preview)
        for private in ("SECRET", "PRIVATE", CDN, "mediaDownloadUrl", "sha256", "metadata"):
            self.assertNotIn(private, serialized)

    def test_manifest_ignores_signed_urls_and_order_but_binds_source_scope_and_integrity(self):
        original = self.worker.read_manifest("RJ123456", API)
        files, directories = original["files"], original["directories"]
        refreshed = copy.deepcopy(files)
        for item in refreshed:
            item["url"] += "?signature=rotated"
        self.assertEqual(original["manifestId"], manifest_id("rj00123456", API + "/", list(reversed(refreshed)), list(reversed(directories))))
        for mutation in ("size", "digest", "path"):
            changed = copy.deepcopy(files)
            changed[0][mutation] = {"size": 999, "digest": ("sha256", "0" * 64), "path": "另一目录/file.wav"}[mutation]
            self.assertNotEqual(original["manifestId"], manifest_id("RJ123456", API, changed, directories))
        self.assertNotEqual(original["manifestId"], manifest_id("RJ123456", "https://api.asmr-100.com", files, directories))
        self.assertNotEqual(original["manifestId"], manifest_id("RJ654321", API, files, directories))
        self.assertNotEqual(original["manifestId"], manifest_id("RJ123456", API, files, directories + ["新增空目录"]))

    def test_directory_selection_uses_boundaries_and_retains_only_relevant_empty_folders(self):
        remote = variant_remote()
        worker = Worker(self.config, self.store, remote, self.kikoeru)
        manifest = worker.read_manifest("RJ123456", API)
        files, directories = select_manifest(manifest, manifest["manifestId"], ["SE", "SE/MP3/01.mp3", "説明.txt"])
        self.assertEqual([item["path"] for item in files], ["SE/MP3/01.mp3", "SE/WAV/01.wav", "説明.txt"])
        self.assertEqual(directories, ["SE", "SE/MP3", "SE/WAV", "SE/空目录"])
        files, directories = select_manifest(manifest, manifest["manifestId"], ["SEなし/WAV/01.wav", "SE/MP3"])
        self.assertEqual([item["path"] for item in files], ["SE/MP3/01.mp3", "SEなし/WAV/01.wav"])
        self.assertEqual(set(directories), {"SE", "SE/MP3", "SEなし", "SEなし/WAV"})

    def test_empty_unknown_traversal_and_partial_selections_fail(self):
        manifest = self.worker.read_manifest("RJ123456", API)
        bad = [[], [""], [".."], ["音频/../01.wav"], ["/音频"], ["音频/"], ["音频//01.wav"],
               ["音频\\01.wav"], ["音频/不存在.wav"], ["空文件夹"], [True], "音频"]
        for selected in bad:
            with self.subTest(selected=selected), self.assertRaises(DownloadError):
                select_manifest(manifest, manifest["manifestId"], selected)
        for identifier, selected in ((None, ["说明.txt"]), ("bad", ["说明.txt"]), (manifest["manifestId"], None)):
            with self.assertRaises(DownloadError):
                validate_selection(identifier, selected)
        with self.assertRaises(DownloadError):
            validate_selection(manifest["manifestId"], ["说明.txt"] * 50_001)

    def test_selected_prepare_persists_exact_scope_and_legacy_prepare_keeps_all_files(self):
        preview = self.worker.preview("RJ123456", API)
        job = self.store.create("RJ123456", API, manifest_id=preview["manifestId"], selected_paths=["音频/01.wav"])
        prepared = self.worker.prepare(job)
        self.assertEqual([item["path"] for item in prepared["files"]], ["音频/01.wav"])
        self.assertEqual(prepared["directories"], ["音频"])
        self.assertEqual((prepared["totalFiles"], prepared["totalBytes"]), (1, 4))
        self.assertEqual(prepared["selectedPaths"], ["音频/01.wav"])
        full = self.worker.prepare({**job, "manifestId": None, "selectedPaths": None}, persist=False)
        self.assertEqual(len(full["files"]), 3)
        self.assertIn("空文件夹", full["directories"])

    def test_stale_manifest_rejected_before_any_media_request_or_task_creation(self):
        preview = self.worker.preview("RJ123456", API)
        self.remote.nodes.append({"type": "other", "title": "新增.bin", "size": 1, "mediaDownloadUrl": CDN + "/new"})
        with self.assertRaisesRegex(DownloadError, "清单已变化"):
            self.worker.prepare_submission("RJ123456", API, preview["manifestId"], ["音频"])
        self.assertEqual(self.remote.requests, [])
        self.assertEqual(self.store.all(), [])

    def test_unknown_sizes_are_explicit_and_capacity_applies_to_selected_files(self):
        self.remote.nodes[1].pop("size")
        self.remote.nodes[2]["size"] = self.config.max_work_bytes + 1
        preview = self.worker.preview("RJ123456", API)
        self.assertEqual(preview["unknownSizeFiles"], 1)
        self.assertIsNone(next(entry for entry in preview["entries"] if entry["path"] == "说明.txt")["size"])
        patch = self.worker.prepare_submission("RJ123456", API, preview["manifestId"], ["音频"])
        self.assertEqual(patch["totalBytes"], 4)
        with self.assertRaisesRegex(DownloadError, "容量"):
            self.worker.prepare_submission("RJ123456", API, preview["manifestId"], ["附赠.zip"])

    def test_restarts_and_retries_retain_selection_and_prepared_manifest(self):
        preview = self.worker.preview("RJ123456", API)
        prepared = self.worker.prepare_submission("RJ123456", API, preview["manifestId"], ["说明.txt"])
        job = self.store.create("rj00123456", API, manifest_id=preview["manifestId"], selected_paths=["说明.txt"], prepared=prepared)
        self.store.update(job["id"], state="downloading")
        self.store.close()
        self.store = Store(self.config.data / "jobs.sqlite3")
        restored = self.store.get(job["id"])
        self.assertEqual(restored["state"], "queued")
        self.assertEqual(restored["selectedPaths"], ["说明.txt"])
        self.assertEqual(restored["manifestId"], preview["manifestId"])
        self.assertEqual(restored["files"], prepared["files"])
        self.store.pause(job["id"])
        retried = self.store.retry(job["id"])
        self.assertEqual(retried["files"], prepared["files"])
        self.assertEqual(self.store.create("RJ123456", API, manifest_id=preview["manifestId"], selected_paths=["说明.txt", "说明.txt"])["id"], job["id"])
        with self.assertRaises(ScopeConflict):
            self.store.create("RJ123456", API)
        with self.assertRaises(ScopeConflict):
            self.store.create("RJ123456", API, manifest_id=preview["manifestId"], selected_paths=["音频"])
        self.assertEqual(self.store.get(job["id"])["selectedPaths"], ["说明.txt"])

    def test_old_alias_rows_cannot_create_duplicate_tasks(self):
        for value, expected in ((" RJ1 ", "RJ000001"), ("rj00123456", "RJ123456"), ("RJ1234567", "RJ01234567")):
            self.assertEqual(work_id(value), expected)
        job = self.job()
        job["workId"] = "rj0000123456"
        self.store.db.execute("UPDATE jobs SET work_id=?, value=? WHERE id=?", (job["workId"], json.dumps(job), job["id"]))
        self.store.db.commit()
        self.assertEqual(self.store.create("RJ123456", API)["id"], job["id"])
        self.assertEqual(self.store.find_work("rj00123456")["id"], job["id"])
        self.assertEqual(public_job(job)["workId"], "RJ123456")
        self.assertEqual(len(self.store.all()), 1)

    def test_inventory_checks_actual_directory_and_index_without_creating_jobs(self):
        self.assertEqual(self.worker.inventory("RJ123456")["state"], "missing")
        folder = self.config.library / "分类" / "[rj00123456] title"
        (folder / "CD1").mkdir(parents=True)
        (folder / "CD1" / "01.Mp3").write_bytes(b"audio")
        result = self.worker.inventory("rj00123456")
        if os.name == "posix":
            self.assertEqual(result["state"], "exists")
            self.assertEqual(result["mediaStatus"], "present")
            self.assertTrue(result["inLibrary"])
        else:
            self.assertEqual(result["state"], "unknown")
            self.assertEqual(result["mediaStatus"], "unreadable")
            self.assertIsNone(result["inLibrary"])
        self.assertFalse(result["indexed"])
        self.assertEqual(result["destination"], str(folder.relative_to(self.config.library)))
        self.assertEqual(self.store.all(), [])
        self.assertEqual(self.remote.requests, [])
        self.assertEqual(self.remote.json_requests, [])

    @unittest.skipUnless(os.name == "posix", "Requires POSIX directory descriptors")
    def test_hidden_and_nas_metadata_paths_do_not_count_as_library_works(self):
        root = self.config.library
        (root / ".RJ123456.link").symlink_to(self.root / "missing")
        for path in (".Trash/RJ123456", "分类/@eaDir/RJ123456", ".RJ123456"):
            hidden = root / path / "01.wav"
            hidden.parent.mkdir(parents=True)
            hidden.write_bytes(b"old")
        self.assertEqual(self.worker.inventory("RJ123456")["state"], "missing")
        self.assertEqual(self.process()["state"], "completed")
        self.assertEqual((root / "RJ123456/音频/01.wav").read_bytes(), b"abcd")
        self.assertEqual((root / ".Trash/RJ123456/01.wav").read_bytes(), b"old")
        self.assertEqual(self.worker.inventory("RJ123456")["destination"], "RJ123456")

    @unittest.skipUnless(os.name == "posix", "Requires POSIX directory descriptors")
    def test_empty_or_metadata_only_directory_blocks_writes_until_rechecked(self):
        folder = self.config.library / "RJ123456"
        folder.mkdir()
        for name, data in [(None, None), ("cover.jpg", b"cover"), ("01.wav", b""), ("._01.wav", b"data")]:
            if name:
                (folder / name).write_bytes(data)
            result = self.worker.inventory("RJ123456")
            self.assertEqual(result["state"], "unknown")
            self.assertIsNone(result["inLibrary"])
            self.assertEqual(result["mediaStatus"], "placeholder")
            self.assertIn("重新检查", result["message"])
        job = self.process()
        self.assertEqual(job["state"], "failed")
        self.assertIn("同名", job["error"])
        self.assertEqual((folder / "cover.jpg").read_bytes(), b"cover")
        self.assertEqual(self.remote.json_requests, [])
        (folder / "01.wav").write_bytes(b"audio")
        self.assertEqual(self.worker.inventory("RJ123456")["mediaStatus"], "present")
        self.assertEqual(self.process(self.store.retry(job["id"]))["state"], "exists")
        self.assertEqual(self.remote.requests, [])

    @unittest.skipUnless(os.name == "posix", "Requires POSIX directory descriptors and symlinks")
    def test_directory_links_and_file_links_never_confirm_media_or_allow_writes(self):
        folder = self.config.library / "RJ123456"
        outside = self.root / "outside"
        outside.mkdir()
        (outside / "01.wav").write_bytes(b"audio")
        for target in (outside, outside / "missing", outside / "01.wav"):
            folder.symlink_to(target)
            result = self.worker.inventory("RJ123456")
            self.assertEqual(result["state"], "unknown")
            self.assertEqual(result["mediaStatus"], "link")
            self.assertIsNone(result["inLibrary"])
            folder.unlink()
        folder.mkdir()
        (folder / "01.wav").symlink_to(outside / "01.wav")
        self.assertEqual(self.worker.inventory("RJ123456")["mediaStatus"], "link")
        self.assertEqual(self.process()["state"], "failed")
        self.assertTrue((folder / "01.wav").is_symlink())
        self.assertEqual((outside / "01.wav").read_bytes(), b"audio")
        self.assertEqual(self.remote.json_requests, [])

    @unittest.skipUnless(os.name == "posix", "Requires POSIX directory descriptors")
    def test_unreadable_directory_is_distinct_from_a_placeholder(self):
        folder = self.config.library / "RJ123456"
        folder.mkdir()
        with patch("nas_downloader.safety.SafeTree.media_status", side_effect=PermissionError("SECRET")):
            result = self.worker.inventory("RJ123456")
            self.assertEqual(result["state"], "unknown")
            self.assertEqual(result["mediaStatus"], "unreadable")
            self.assertIsNone(result["inLibrary"])
            self.assertIn("权限", result["message"])
            self.assertNotIn("SECRET", json.dumps(result))
            self.assertEqual(self.process()["state"], "failed")
        self.assertEqual(self.worker.inventory("RJ123456")["mediaStatus"], "placeholder")
        folder.rmdir()
        self.assertEqual(self.worker.inventory("RJ123456")["state"], "missing")

    def test_inventory_errors_are_unknown_never_missing_and_existing_evidence_wins(self):
        self.kikoeru.error = RuntimeError("https://secret:password@private/?token=SECRET")
        result = self.worker.inventory("RJ123456")
        self.assertEqual(result["state"], "unknown")
        self.assertIsNone(result["indexed"])
        self.assertNotIn("SECRET", json.dumps(result))
        (self.config.library / "RJ123456").mkdir()
        with patch.object(self.worker, "media_status", return_value="present"):
            self.assertEqual(self.worker.inventory("RJ123456")["state"], "exists")
        self.kikoeru.error = None
        with patch.object(self.worker, "existing_directory", side_effect=PermissionError()):
            self.assertEqual(self.worker.inventory("RJ123456")["state"], "unknown")
            self.kikoeru.exists = True
            result = self.worker.inventory("RJ123456")
            self.assertEqual(result["state"], "exists")
            self.assertIsNone(result["inLibrary"])

    def test_inventory_exposes_only_public_existing_job_fields(self):
        job = self.job()
        self.store.update(job["id"], files=[{"url": "SECRET"}], metadata={"token": "SECRET"})
        result = self.worker.inventory("rj00123456")
        self.assertEqual(result["job"]["id"], job["id"])
        self.assertNotIn("SECRET", json.dumps(result))

    def test_preview_readers_are_separate_from_active_download_sessions_and_closed(self):
        worker = Worker(self.config, self.store)
        remote, kikoeru = FakeRemote(), FakeKikoeru()
        remote.session, kikoeru.session = Mock(), Mock()
        worker.remote_factory = lambda: remote
        worker.kikoeru_factory = lambda: kikoeru
        with patch.object(worker.remote, "json", side_effect=AssertionError("worker session used")):
            self.assertEqual(worker.preview("RJ123456", API)["totalFiles"], 3)
        self.assertEqual(worker.inventory("RJ123456")["state"], "missing")
        remote.session.close.assert_called_once()
        kikoeru.session.close.assert_called_once()
        worker.remote.session.close()
        worker.kikoeru.session.close()


class LocalDownloadTree:
    """Portable byte-I/O adapter for download_file tests, not a SafeTree substitute.

    Production no-follow/atomic-publication behavior is tested separately on POSIX.
    """
    def __init__(self, root):
        self.root = root

    def exists(self, path):
        return (self.root / path).exists()

    def size(self, path):
        return (self.root / path).stat().st_size

    def unlink(self, path):
        (self.root / path).unlink(missing_ok=True)

    def open(self, path, flags, create_parents=False):
        target = self.root / path
        if create_parents:
            target.parent.mkdir(parents=True, exist_ok=True)
        fd = os.open(target, flags | getattr(os, "O_BINARY", 0), 0o600)
        return os.fdopen(fd, "r+b" if flags & os.O_RDWR else "rb")

    def sha256(self, path):
        return hashlib.sha256((self.root / path).read_bytes()).hexdigest()

    def move(self, source, destination):
        target = self.root / destination
        target.parent.mkdir(parents=True, exist_ok=True)
        (self.root / source).rename(target)


class DownloadScopeTests(Base):
    def test_unknown_size_cannot_exceed_work_capacity_while_streaming(self):
        self.worker.config = replace(self.config, max_work_bytes=8)
        self.remote.nodes[1].pop("size")
        self.remote.nodes[1]["sha256"] = hashlib.sha256(b"hello").hexdigest()
        job = self.job()
        for has_length in (True, False):
            with self.subTest(has_length=has_length):
                files = self.worker.prepare(job)["files"]
                root = self.config.staging / str(has_length)
                root.mkdir()
                response = Response(b"hello")
                if not has_length:
                    del response.headers["Content-Length"]
                self.remote.scripted[CDN + "/readme"] = [response]
                with self.assertRaisesRegex(DownloadError, "容量"):
                    self.worker.download_file(job["id"], files, 1, LocalDownloadTree(root))
                self.assertTrue(response.closed)
                self.assertEqual(sum(p.stat().st_size for p in root.rglob("*") if p.is_file()), 0)

    def test_actual_download_loop_only_requests_selected_mp3_and_no_se_wav_bytes(self):
        remote = variant_remote()
        worker = Worker(self.config, self.store, remote, self.kikoeru)
        preview = worker.preview("RJ123456", API)
        selected = ["SE/MP3", "SEなし/WAV/01.wav"]
        job = self.store.create("RJ123456", API, manifest_id=preview["manifestId"], selected_paths=selected)
        prepared = worker.prepare(job)
        root = self.config.staging / job["id"]
        root.mkdir()
        tree = LocalDownloadTree(root)
        for index in range(len(prepared["files"])):
            worker.download_file(job["id"], prepared["files"], index, tree)
            worker.progress(job["id"], prepared["files"])
        files = list((root / "payload").rglob("*"))
        self.assertEqual({p.relative_to(root / "payload").as_posix() for p in files if p.is_file()},
                         {"SE/MP3/01.mp3", "SEなし/WAV/01.wav"})
        self.assertEqual([url for url, _ in remote.requests], [CDN + "/0", CDN + "/3"])
        for item in prepared["files"]:
            self.assertEqual((root / "payload" / item["path"]).read_bytes(), remote.content[item["url"]])
            self.assertTrue(item["done"])
        result = self.store.get(job["id"])
        self.assertEqual((result["completedFiles"], result["totalFiles"], result["downloadedBytes"]), (2, 2, 9))


@unittest.skipUnless(os.name == "posix", "Requires real POSIX SafeTree, directory fsync and kernel no-replace publication")
class SelectedPublicationTests(Base):
    def test_resume_refreshes_expired_urls_by_path_without_broadening_the_selection(self):
        preview = self.worker.preview("RJ123456", API)
        selected = ["音频", "说明.txt"]
        prepared = self.worker.prepare_submission("RJ123456", API, preview["manifestId"], selected)
        job = self.store.create("RJ123456", API, manifest_id=preview["manifestId"],
                                selected_paths=selected, prepared=prepared)
        old = CDN + "/readme"
        self.remote.scripted[old] = [
            Response(b"he", headers={"Content-Length": "5", "ETag": '"v1"'},
                     callback=lambda: self.store.pause(job["id"])),
            Response(status=403)]
        self.assertEqual(self.process(job)["state"], "paused")
        new = old + "?signature=renewed"
        self.remote.nodes[1]["mediaDownloadUrl"] = new
        self.remote.content[new] = b"world"
        self.remote.nodes.reverse()
        self.store.retry(job["id"])
        done = self.process(self.store.take())
        self.assertEqual(done["state"], "completed", done["error"])
        self.assertEqual(done["selectedPaths"], selected)
        self.assertEqual([url for url, _ in self.remote.requests], [CDN + "/audio", old, old, new])
        self.assertEqual(self.remote.requests[-2][1]["Range"], "bytes=2-")
        self.assertNotIn("Range", self.remote.requests[-1][1])
        final = self.config.library / "RJ123456"
        self.assertEqual((final / "说明.txt").read_bytes(), b"world")
        self.assertFalse((final / "附赠.zip").exists())

    def test_expired_link_cannot_extend_a_directory_selected_in_the_preview(self):
        preview = self.worker.preview("RJ123456", API)
        prepared = self.worker.prepare_submission("RJ123456", API, preview["manifestId"], ["音频"])
        job = self.store.create("RJ123456", API, manifest_id=preview["manifestId"],
                                selected_paths=["音频"], prepared=prepared)
        self.remote.scripted[CDN + "/audio"] = [Response(status=403)]
        self.remote.nodes[0]["children"].append({"type": "audio", "title": "02.wav", "size": 3,
                                                  "mediaDownloadUrl": CDN + "/zip"})
        failed = self.process(job)
        self.assertEqual(failed["state"], "failed")
        self.assertIn("清单已变化", failed["error"])
        self.assertEqual(len(self.remote.requests), 1)
        self.assertEqual([item["path"] for item in failed["files"]], ["音频/01.wav"])
        self.assertFalse((self.config.library / "RJ123456").exists())

    def test_expired_link_full_tree_refresh_rejects_changed_checksum(self):
        job = self.worker.prepare(self.job())
        self.remote.nodes[0]["children"][0]["sha256"] = "0" * 64
        self.remote.scripted[CDN + "/audio"] = [Response(status=410)]
        failed = self.process(job)
        self.assertEqual(failed["state"], "failed")
        self.assertIn("清单已变化", failed["error"])
        self.assertEqual(len(self.remote.requests), 1)

    def test_full_worker_publishes_only_selected_original_files_and_empty_subdirectories(self):
        remote = variant_remote()
        worker = Worker(self.config, self.store, remote, self.kikoeru)
        preview = worker.preview("RJ123456", API)
        job = self.store.create("RJ123456", API, manifest_id=preview["manifestId"], selected_paths=["SE"])
        worker.process(job["id"])
        result = self.store.get(job["id"])
        self.assertEqual(result["state"], "completed", result["error"])
        final = self.config.library / "RJ123456"
        self.assertEqual({p.relative_to(final).as_posix() for p in final.rglob("*") if p.is_file()},
                         {"SE/MP3/01.mp3", "SE/WAV/01.wav"})
        self.assertTrue((final / "SE/空目录").is_dir())
        self.assertEqual([url for url, _ in remote.requests], [CDN + "/0", CDN + "/1"])
        self.assertEqual(result["selectedPaths"], ["SE"])

    def test_unselected_file_in_staging_blocks_publication_without_deleting_it(self):
        preview = self.worker.preview("RJ123456", API)
        job = self.store.create("RJ123456", API, manifest_id=preview["manifestId"], selected_paths=["音频"])
        unexpected = self.config.staging / job["id"] / "payload" / "unselected.txt"
        unexpected.parent.mkdir(parents=True)
        unexpected.write_bytes(b"keep")
        self.worker.process(job["id"])
        self.assertEqual(self.store.get(job["id"])["state"], "failed")
        self.assertFalse((self.config.library / "RJ123456").exists())
        self.assertEqual(unexpected.read_bytes(), b"keep")


class SelectionHttpTests(Base):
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
        self.thread.join(timeout=5)
        self.client.close()
        super().tearDown()

    def post(self, route, body):
        return self.client.post(self.base + route, headers=self.auth, json=body, timeout=5)

    def independent_post(self, route, body):
        with requests.Session() as client:
            client.trust_env = False
            return client.post(self.base + route, headers=self.auth, json=body, timeout=5)

    def selection(self):
        preview = self.post("/api/preview", {"workId": "RJ123456", "sourceUrl": API})
        self.assertEqual(preview.status_code, 200)
        return {"workId": "rj00123456", "sourceUrl": API,
                "manifestId": preview.json()["manifestId"], "selectedPaths": ["音频/01.wav"]}

    def test_large_previews_have_the_same_limit_as_selections(self):
        check_tree_limits(50_000, 32)
        names = [f"{i}.wav" for i in range(50_000)]
        self.assertEqual(validate_selection("a" * 64, names), names)
        with self.assertRaises(ManifestLimitError) as overflow:
            check_tree_limits(50_001, 0)
        with patch.object(self.worker, "preview", side_effect=overflow.exception):
            response = self.post("/api/preview", {"workId": "RJ123456", "sourceUrl": API})
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.json()["code"], "manifest_limit")
        self.assertIn("50000", response.json()["error"])

    def test_new_routes_require_authorization_and_have_exact_response_contracts(self):
        for route in ("/api/inventory", "/api/preview"):
            self.assertEqual(self.client.post(self.base + route, timeout=5).status_code, 401)
        result = self.post("/api/inventory", {"workId": "rj00123456"})
        self.assertEqual(result.status_code, 200)
        self.assertEqual(set(result.json()), {"workId", "state", "inLibrary", "indexed", "destination", "job", "message"})
        self.assertEqual(result.json()["workId"], "RJ123456")
        selection = self.selection()
        queued = self.post("/api/jobs", selection)
        self.assertEqual(queued.status_code, 200)
        self.assertEqual(queued.json()["totalFiles"], 1)
        stored = self.store.get(queued.json()["id"])
        self.assertEqual([item["path"] for item in stored["files"]], ["音频/01.wav"])
        self.assertNotIn("selectedPaths", queued.json())
        self.assertNotIn("files", queued.json())

    def test_invalid_selection_payloads_fail_without_queuing_or_downloading(self):
        payload = self.selection()
        for change in ({"selectedPaths": []}, {"selectedPaths": ["../bad"]}, {"selectedPaths": ["unknown"]},
                       {"manifestId": "bad"}, {"manifestId": None}, {"selectedPaths": None}, {"url": CDN + "/injected"}):
            with self.subTest(change=change):
                self.assertEqual(self.post("/api/jobs", {**payload, **change}).status_code, 400)
        for missing in ("manifestId", "selectedPaths"):
            self.assertEqual(self.post("/api/jobs", {key: value for key, value in payload.items() if key != missing}).status_code, 400)
        self.assertEqual(self.store.all(), [])
        self.assertEqual(self.remote.requests, [])

    def test_changed_upstream_manifest_rejects_submission_without_silent_extra_files(self):
        payload = self.selection()
        self.remote.nodes[0]["children"][0]["size"] += 1
        response = self.post("/api/jobs", payload)
        self.assertEqual(response.status_code, 400)
        self.assertIn("清单已变化", response.json()["error"])
        self.assertEqual(self.store.all(), [])

    def test_same_scope_is_idempotent_but_full_and_partial_scope_conflict(self):
        selection = self.selection()
        old = self.post("/api/jobs", {"workId": "RJ123456", "sourceUrl": API}).json()
        count = len(self.remote.json_requests)
        duplicate = self.post("/api/jobs", {"workId": "rj00123456", "sourceUrl": API})
        self.assertEqual(duplicate.json()["id"], old["id"])
        selected = self.post("/api/jobs", selection)
        self.assertEqual(selected.status_code, 409)
        self.assertEqual(len(self.remote.json_requests), count)
        self.assertIsNone(self.store.get(old["id"])["selectedPaths"])

    def test_selection_body_over_old_8k_limit_is_supported_and_new_limit_is_enforced(self):
        payload = self.selection()
        payload["selectedPaths"] *= 500
        self.assertGreater(len(json.dumps(payload)), 8192)
        response = self.post("/api/jobs", payload)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(self.store.get(response.json()["id"])["selectedPaths"], ["音频/01.wav"])
        # An oversized declared body is rejected before it is read. Do not send
        # a megabyte after that rejection: closing unread input can cause a TCP
        # reset on Windows and hide the already-issued HTTP error from requests.
        connection = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=5)
        try:
            connection.request("POST", "/api/preview", headers={**self.auth,
                               "Content-Type": "application/json", "Content-Length": str(MAX_REQUEST_BYTES + 1)})
            response = connection.getresponse()
            self.assertEqual(response.status, 400)
            self.assertIn("error", json.loads(response.read()))
        finally:
            connection.close()

    def test_slow_preview_and_selected_submission_do_not_block_pause(self):
        other = self.store.create("RJ654321", API)
        selection = self.selection()
        original_json = self.remote.json
        for route, body in (("/api/preview", {"workId": "RJ123456", "sourceUrl": API}), ("/api/jobs", selection)):
            entered, release = threading.Event(), threading.Event()
            def slow_json(url):
                entered.set()
                if not release.wait(5):
                    raise DownloadError("synthetic timeout")
                return original_json(url)
            with patch.object(self.remote, "json", side_effect=slow_json), ThreadPoolExecutor(max_workers=1) as pool:
                future = pool.submit(self.post, route, body)
                try:
                    self.assertTrue(entered.wait(2))
                    result = self.independent_post(f'/api/jobs/{other["id"]}/pause', {})
                    self.assertEqual(result.status_code, 200)
                    self.assertFalse(future.done())
                finally:
                    release.set()
                self.assertEqual(future.result(timeout=3).status_code, 200)

    def test_simultaneous_selections_create_one_immutable_task(self):
        payload = self.selection()
        alternate = {**payload, "selectedPaths": ["说明.txt"]}
        with ThreadPoolExecutor(max_workers=2) as pool:
            futures = [pool.submit(self.independent_post, "/api/jobs", value)
                       for value in (payload, alternate)]
            responses = [future.result() for future in futures]
        self.assertEqual(sorted(response.status_code for response in responses), [200, 409])
        self.assertEqual(len(self.store.all()), 1)
        stored = self.store.all()[0]
        self.assertIn(stored["selectedPaths"], (["音频/01.wav"], ["说明.txt"]))
        self.assertEqual(len(stored["files"]), 1)
        identical = {**payload, "selectedPaths": stored["selectedPaths"] * 2}
        self.assertEqual(self.post("/api/jobs", identical).json()["id"], stored["id"])
