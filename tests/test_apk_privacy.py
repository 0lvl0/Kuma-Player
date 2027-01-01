import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
import zipfile


SCRIPT = Path(__file__).resolve().parents[1] / "tools" / "check-apk-privacy.py"


class ApkPrivacyTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.apk = Path(directory.name) / "private-test-user.apk"

    def check(self, expected_code):
        run = subprocess.run([sys.executable, "-B", str(SCRIPT), str(self.apk)],
                             capture_output=True, text=True)
        self.assertEqual(run.returncode, expected_code, run.stderr)
        for marker in ("private-test-user", "PRIVATE KEY", "secret-content", str(self.apk)):
            self.assertNotIn(marker, run.stdout + run.stderr)
        if expected_code == 2:
            self.assertFalse(run.stdout)
            self.assertNotIn("Traceback", run.stderr)
            return
        return json.loads(run.stdout)

    def test_release_paths_and_apk_public_signature(self):
        with zipfile.ZipFile(self.apk, "w") as apk:
            apk.writestr("META-INF/CERT.RSA", b"signature")
            apk.writestr("lib/arm64-v8a/libapp.so", b"/kuma-build/cargo/pkg/src/lib.rs")
        report = self.check(0)
        self.assertEqual(report["entries"], 2)
        self.assertEqual(report["hits"], 0)

    def test_uncompressed_contents_and_encodings(self):
        files = {
            "lib/arm64-v8a/libapp.so": b"\x00/Users/private-test-user/src\x00" * 2,
            "classes.dex": "C:\\USERS\\private-test-user\\src".encode("utf-16-le"),
            "assets/app.js": "/home/private-test-user/project".encode("utf-16-be"),
            "assets/build": b"/private/var/folders/secret-content",
            "assets/data": b"-----BEGIN EC PRIVATE KEY-----\nsecret-content",
        }
        with zipfile.ZipFile(self.apk, "w", zipfile.ZIP_DEFLATED) as apk:
            for name, contents in files.items():
                apk.writestr(name, contents)
        report = self.check(1)
        self.assertEqual(report["entries"], len(files))
        self.assertEqual(report["bytes"], sum(map(len, files.values())))
        self.assertEqual(report["hits"], 6)
        self.assertEqual({f["entry"] for f in report["findings"]}, set(files))

    def test_redacted_paths_and_zip_comments(self):
        with zipfile.ZipFile(self.apk, "w") as apk:
            member = zipfile.ZipInfo("Users/private-test-user/project.txt")
            member.comment = b"/home/private-test-user/src"
            apk.writestr(member, b"")
            apk.comment = b"C:/Users/private-test-user/folder"
        report = self.check(1)
        self.assertEqual(report["hits"], 3)
        self.assertEqual({f["entry"] for f in report["findings"]}, {"archive-comment", "member#1"})

    def test_signing_filenames_are_redacted(self):
        names = ["private-test-user." + ext for ext in ("jks", "keystore", "key", "P12", "pfx", "pk8")]
        names.append("key.properties")
        with zipfile.ZipFile(self.apk, "w") as apk:
            for name in names:
                apk.writestr("assets/" + name, b"secret-content")
        self.assertEqual(self.check(1)["hits"], len(names))

    def test_invalid_and_bad_crc_fail_closed(self):
        self.check(2)
        self.apk.write_bytes(b"invalid")
        self.check(2)
        with zipfile.ZipFile(self.apk, "w") as apk:
            apk.writestr("assets/private-test-user.dat", b"payload")
        self.apk.write_bytes(self.apk.read_bytes().replace(b"payload", b"mutated"))
        self.check(2)


if __name__ == "__main__":
    unittest.main()
