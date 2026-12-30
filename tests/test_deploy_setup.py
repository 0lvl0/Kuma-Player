"""Run with python3 -m unittest discover -s tests -p 'test_deploy_setup.py'."""
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from deploy import setup


class SetupTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name).resolve()
        self.deploy = self.base / "deploy"
        for service in ("voice-comic", "nas-download"):
            folder = self.deploy / service
            folder.mkdir(parents=True)
            template = next((setup.ROOT / service).glob("compose.y*ml"))
            shutil.copy(template, folder)
        self.media = self.base / "媒体库" / "作品 文件夹"
        self.media.mkdir(parents=True)
        fixture = patch.object(setup, "ROOT", self.deploy)
        fixture.start()
        self.addCleanup(fixture.stop)
        self.addCleanup(os.umask, os.umask(0o077))

    def test_fresh_projects_and_no_overwrite(self):
        inputs = ["1", "192.168.1.4", "", str(self.media), "y",
                  "2", "192.168.1.4", "41800", str(self.media), "192.168.1.4:12345", "", "y"]
        with patch("builtins.input", side_effect=inputs), patch("builtins.print") as output, \
             patch("sys.stdin.isatty", return_value=True), patch("os.geteuid", return_value=501), \
             patch("getpass.getpass", return_value="sample-only"), patch("subprocess.run") as run:
            setup.main()
            setup.main()
            self.assertEqual(run.call_count, 2)
            for call in run.call_args_list:
                self.assertEqual(call.args[0][-2:], ["config", "--quiet"])
        self.assertIn("VOICE_COMIC_PORT='8080'", (self.deploy / "voice-comic/.env").read_text())
        project = self.deploy / "nas-download"
        config = (project / ".env").read_text()
        self.assertIn("NAS_DOWNLOAD_PORT='41800'", config)
        self.assertIn("NAS_LIBRARY_SUBDIR='作品 文件夹'", config)
        self.assertIn("KIKOERU_URL='http://192.168.1.4:12345'", config)
        files = project / "private/downloader"
        token = (files / "api-token").read_text().strip()
        self.assertRegex(token, "^[a-f0-9]{64}$")
        self.assertEqual((files / "kikoeru-password").read_text().strip(), "sample-only")
        for secret in (token, "sample-only"):
            self.assertNotIn(secret, str(output.call_args_list) + config)
        for f in (project / ".env", files / "api-token", files / "kikoeru-password"):
            self.assertEqual(f.stat().st_mode & 0o777, 0o600)
        with self.assertRaises(ValueError):
            setup.prepare(project, {}, "new")
        self.assertEqual((files / "api-token").read_text().strip(), token)

    def test_bad_settings_leave_no_profile(self):
        for url in ["http://127.0.0.1", "https://user:pass@nas", "https://nas/?token=bad", "http://example.org"]:
            with self.assertRaises(ValueError):
                setup.server_url(url)
        link = self.base / "alias"
        link.symlink_to(self.media)
        for folder in (link, self.deploy, Path("/"), self.base / "missing"):
            with self.assertRaises(ValueError):
                setup.directory(str(folder), True)
        project = self.deploy / "nas-download"
        with patch("subprocess.run", side_effect=subprocess.CalledProcessError(1, "docker")):
            with self.assertRaises(subprocess.CalledProcessError):
                setup.prepare(project, {}, "sample-only")
        self.assertEqual([p.name for p in project.iterdir()], ["compose.yml"])


if __name__ == "__main__":
    unittest.main()
