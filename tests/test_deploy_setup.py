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

    def test_ula_bind_address_for_compose_and_player(self):
        self.assertEqual(setup.address("192.168.1.4"), "192.168.1.4")
        self.assertEqual(setup.address("[fc00::1]"), "[fc00::1]")
        for value in ("::", "::1", "fe80::1", "2001:db8::1", "fd::1", "fd00::1%eth0", "[fd00::1]:8092", "[10.0.0.1]"):
            with self.subTest(value=value), self.assertRaises(ValueError):
                setup.address(value)
        inputs = ["1", "FD00:0:0:0:0:0:0:2", "41810", self.media.as_posix(), "y"]
        with patch("builtins.input", side_effect=inputs), patch("builtins.print") as output, patch("subprocess.run"):
            setup.main()
        config = (self.deploy / "voice-comic/.env").read_text(encoding="utf-8")
        self.assertIn("VOICE_COMIC_BIND_IP='[fd00::2]'", config)
        self.assertIn("http://[fd00::2]:41810", str(output.call_args_list))

    def test_kikoeru_address_completion(self):
        for value, expected in (
            ("192.168.1.4:8888", "http://192.168.1.4:8888"),
            ("192.168.1.4:41695", "http://192.168.1.4:41695"),
            ("[fc00::1]:41695/k", "http://[fc00::1]:41695/k"),
            ("[FDFF::2]", "http://[FDFF::2]"),
            ("[fd00::1]:443/k", "https://[fd00::1]:443/k"),
            ("http://[fd00::1]:8888", "http://[fd00::1]:8888"),
            ("https://[fd00::1]/k", "https://[fd00::1]/k"),
            ("[2001:db8::1]:8080", "https://[2001:db8::1]:8080"),
            ("100.65.1.2:443/k", "https://100.65.1.2:443/k"),
            ("music.example.org:8443/kikoeru/", "https://music.example.org:8443/kikoeru"),
            ("music.example.org:8443/音乐 库", "https://music.example.org:8443/音乐%20库"),
            ("192.168.1.4:8888/音乐%20库", "http://192.168.1.4:8888/音乐%20库"),
            ("203.0.113.40", "https://203.0.113.40"),
            ("https://10.1.1.5", "https://10.1.1.5"),
        ):
            self.assertEqual(setup.server_url(value), expected)
        for value in ("http://music.example.org", "http://203.0.113.40", "user:password@nas.example",
                      "http://[fe80::1]", "http://[fd::1]", "http://[2001:db8::1]", "http://[fd00::1%25eth0]",
                      "localhost:8888", "10.1:443", "10.1:8888", "nas.example.org:", "https:/nas.example.org"):
            with self.subTest(value=value), self.assertRaises(ValueError):
                setup.server_url(value)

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
