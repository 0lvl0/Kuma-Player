import runpy
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

SIGN = runpy.run_path(str(Path(__file__).resolve().parents[1] / "tools" / "sign-android-release.py"))
PACKAGE = "package: name='org.kumaplayer.mobile' versionCode='19' versionName='0.3.1'\nnative-code: 'arm64-v8a'\n"
MANIFEST = "A: android:allowBackup(0x01010280)=false\n"


class AndroidReleaseTests(unittest.TestCase):
    def inspect(self, package=PACKAGE, manifest=MANIFEST):
        with patch("subprocess.run", side_effect=[SimpleNamespace(stdout=package),
                   SimpleNamespace(stdout=manifest), None, None]) as run:
            SIGN["inspect"]("app.apk", "0.3.1", 19)
            self.assertEqual([call.args[0][0] for call in run.call_args_list[:3]],
                             ["aapt2", "aapt2", "zipalign"])
            self.assertEqual(run.call_args_list[-1].args[0][1].name, "check-apk-privacy.py")

    def test_release_contract(self):
        self.inspect()
        for package in [PACKAGE.replace("19", "18"), PACKAGE.replace("mobile", "test"),
                        PACKAGE.replace("arm64-v8a", "x86_64"), PACKAGE + "application-debuggable"]:
            with self.assertRaises(SystemExit):
                self.inspect(package=package)

    def test_manifest_guards(self):
        for manifest in ["", MANIFEST.replace("false", "true"), MANIFEST + "android:debuggable(0x1)=true",
                         MANIFEST + "android:testOnly(0x2)=true"]:
            with self.assertRaises(SystemExit):
                self.inspect(manifest=manifest)

    def test_signature_must_match_one_pinned_certificate_and_both_schemes(self):
        digest = "ab" * 32
        cert = f"Signer #1 certificate SHA-256 digest: {digest}\n"
        schemes = "Number of signers: 1\nVerified using v2 scheme (APK Signature Scheme v2): true\n" \
                  "Verified using v3 scheme (APK Signature Scheme v3): true\n"
        with patch("subprocess.run") as run:
            run.return_value.stdout = schemes + cert
            SIGN["verify"]("app.apk", digest)
            run.return_value.stdout = schemes + cert.replace("Signer #1", "V2 Signer:") + cert.replace("Signer #1", "V3 Signer:")
            SIGN["verify"]("app.apk", digest)
            for report in [schemes.replace("signers: 1", "signers: 2") + cert + cert,
                           schemes + cert + cert.replace(digest, "cd" * 32), schemes + cert.replace(digest, "cd" * 32),
                           schemes.replace("true", "false", 1) + cert, ""]:
                run.return_value.stdout = report
                with self.assertRaises(SystemExit):
                    SIGN["verify"]("app.apk", digest)
