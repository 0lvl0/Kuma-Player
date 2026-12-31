"""Run with python3 -B -m unittest discover -s tests -p test_publish_player_updates.py."""
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch


script = Path(__file__).resolve().parents[1] / "tools/publish-player-updates.py"
spec = importlib.util.spec_from_file_location("publish_player_updates", script)
publish = importlib.util.module_from_spec(spec)
spec.loader.exec_module(publish)


def packet(build=9, version="0.3.0", channel="beta", platform="windows",
           data=b"installer", page="index.html"):
    files = {f"KumaPlayer-{version}-{build}-windows.exe": data, page: b"download"}
    payload = dict(version=version, build=build, channel=channel, platform=platform,
                   files={n: hashlib.sha256(b).hexdigest() for n, b in files.items()})
    manifest = json.dumps(dict(payload=json.dumps(payload), signature="test"))
    bodies = [files[name] for name in sorted(files)]
    header = json.dumps([manifest, list(map(len, bodies))]).encode()
    return header + b"\n" + b"".join(bodies)


class PublishUpdatesTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(dir="/private/tmp" if Path("/private/tmp").is_dir() else None)
        self.addCleanup(temp.cleanup)
        self.www = Path(temp.name).resolve()
        self.beta = self.www / "kuma/updates/v1/beta"
        self.latest = self.beta / "windows.json"
        self.versions = self.beta / "windows"

    def receive(self, raw):
        publish.receive(io.BytesIO(raw), self.www)

    def test_numeric_versions_and_isolated_channels_and_platforms(self):
        self.receive(packet())
        ios = self.beta / "ios.json"
        ios.write_bytes(b"untouched")
        self.receive(packet(build=10))
        self.receive(packet(channel="stable", build=1))
        self.assertEqual(json.loads(json.loads(self.latest.read_bytes())["payload"])["build"], 10)
        self.assertEqual(ios.read_bytes(), b"untouched")
        self.assertEqual((self.versions / "0.3.0-9/index.html").read_bytes(), b"download")
        self.assertEqual((self.versions / "0.3.0-10/KumaPlayer-0.3.0-10-windows.exe").read_bytes(), b"installer")
        self.receive(packet(version="0.3.1", build=1))
        self.assertTrue((self.versions / "0.3.1-1/index.html").is_file())

    def test_failed_upload_preserves_current_release(self):
        self.receive(packet())
        before = self.latest.read_bytes()
        incoming = packet(build=10)
        for raw in (incoming[:-1] + b"x", incoming[:-1], incoming + b"x",
                    packet(build=8), packet(version="0.2.99", build=99), packet(data=b"other")):
            with self.subTest(raw=raw[-50:]), self.assertRaises((ValueError, OSError)):
                self.receive(raw)
            self.assertEqual(self.latest.read_bytes(), before)
            self.assertFalse((self.versions / "0.3.0-10").exists())
            self.assertEqual((self.versions / "0.3.0-9/KumaPlayer-0.3.0-9-windows.exe").read_bytes(), b"installer")

    def test_rejects_traversal_and_symlinked_directories(self):
        for key in ("channel", "platform", "version", "page"):
            with self.subTest(key=key), self.assertRaises((ValueError, OSError)):
                self.receive(packet(**{key: "../escape"}))
        self.assertFalse(list(self.www.rglob("escape*")))
        self.beta.mkdir(parents=True, exist_ok=True)
        target = self.www / "other"
        target.mkdir()
        self.versions.symlink_to(target, target_is_directory=True)
        with self.assertRaises((ValueError, OSError)):
            self.receive(packet())
        self.assertFalse(self.latest.exists())
        self.assertEqual(list(target.iterdir()), [])

    def test_conflicting_staged_version_is_not_replaced(self):
        self.receive(packet())
        before = self.latest.read_bytes()
        conflict = self.versions / "0.3.0-10/index.html"
        conflict.parent.mkdir()
        conflict.write_bytes(b"other")
        with self.assertRaises((ValueError, OSError)):
            self.receive(packet(build=10))
        self.assertEqual(conflict.read_bytes(), b"other")
        self.assertEqual(self.latest.read_bytes(), before)

    def test_interrupted_manifest_switch_allows_identical_retry(self):
        self.receive(packet())
        before = self.latest.read_bytes()
        upload = packet(build=10)
        with patch.object(Path, "replace", side_effect=OSError("interrupted")), self.assertRaises(OSError):
            self.receive(upload)
        self.assertEqual(self.latest.read_bytes(), before)
        self.assertTrue((self.versions / "0.3.0-10/index.html").is_file())
        self.receive(upload)
        self.assertEqual(json.loads(json.loads(self.latest.read_bytes())["payload"])["build"], 10)

    def test_rejects_symlinked_files_even_when_contents_match(self):
        self.receive(packet())
        for path in [self.versions / "0.3.0-9/index.html", self.latest]:
            original = self.www / path.name
            path.rename(original)
            path.symlink_to(original)
            with self.assertRaises(ValueError):
                self.receive(packet())
            self.assertTrue(path.is_symlink())
            path.unlink()
            original.rename(path)
