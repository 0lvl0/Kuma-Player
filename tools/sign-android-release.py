#!/usr/bin/env python3
"""Sign one locally built ARM64 release. Only apksigner receives password input."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]


def require(condition, message):
    if not condition:
        raise SystemExit(message)


def inspect(apk, version, code):
    result = subprocess.run(["aapt2", "dump", "badging", apk], stdin=subprocess.DEVNULL,
                            capture_output=True, check=True, text=True).stdout
    expected = f"package: name='org.kumaplayer.mobile' versionCode='{code}' versionName='{version}'"
    require(result.startswith(expected) and "native-code: 'arm64-v8a'" in result,
            "应用标识、版本、升级码或架构不匹配。")
    manifest = subprocess.run(["aapt2", "dump", "xmltree", "--file", "AndroidManifest.xml", apk],
                              stdin=subprocess.DEVNULL, capture_output=True, check=True, text=True).stdout
    require("application-debuggable" not in result and not re.search(
        r":(?:debuggable|testOnly)\([^)]*\)=(?!false\b)", manifest),
        "不可发布调试包或仅供测试的安装包。")
    require(re.search(r":allowBackup\([^)]*\)=false\b", manifest), "未确认禁用应用备份。")
    subprocess.run(["zipalign", "-c", "-P", "16", "4", apk], stdin=subprocess.DEVNULL, check=True)
    subprocess.run([sys.executable, ROOT / "tools" / "check-apk-privacy.py", apk],
                   stdin=subprocess.DEVNULL, check=True)


def verify(apk, fingerprint):
    report = subprocess.run(["apksigner", "verify", "--verbose", "--print-certs", apk],
                            stdin=subprocess.DEVNULL, check=True, capture_output=True, text=True).stdout
    # Build Tools 37 labels certificates by signing scheme. Older releases
    # use "Signer #1". All reported schemes must attest to the same signer.
    require(re.findall(r"^Number of signers: (\d+)$", report, re.M) == ["1"], "签名者数量异常。")
    digests = re.findall(r"^.*? certificate SHA-256 digest: ([0-9a-fA-F]{64})$", report, re.M)
    require({d.lower() for d in digests} == {fingerprint}, "发行证书指纹不匹配。")
    for scheme in ("v2", "v3"):
        require(re.search(rf"^Verified using {scheme} scheme .*: true$", report, re.M),
                f"未通过 {scheme} 签名验证。")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("apk", type=Path)
    parser.add_argument("--keystore", required=True, type=Path)
    parser.add_argument("--cert-sha256", required=True)
    args = parser.parse_args()
    digest = args.cert_sha256.lower().replace(":", "")
    require(re.fullmatch(r"[a-f0-9]{64}", digest), "请提供已核对的发行证书 SHA-256。")
    keystore = args.keystore.resolve(strict=True)
    require(ROOT not in keystore.parents, "签名文件须放在仓库外。")
    version = json.loads((ROOT / "package.json").read_text())["version"]
    require(re.fullmatch(r"\d+\.\d+\.\d+", version), "请使用正式版本号。")
    state = ROOT / "state"
    code = int((state / "android-version-code").read_text())
    build = int((state / f"mobile-build-android-{version}").read_text())
    require(code > 0 and build > 0, "构建记录无效。")
    path = ROOT / "release" / "mobile"
    path.mkdir(parents=True, exist_ok=True)
    out = path / f"KumaPlayer-{version}-{build}-Tauri-Android-arm64-release.apk"
    require(not out.exists(), "正式包已存在，请增加构建号。")
    with tempfile.TemporaryDirectory(dir=path) as temp:
        aligned = Path(temp) / "aligned.apk"
        signed = Path(temp) / "signed.apk"
        subprocess.run(["zipalign", "-P", "16", "4", args.apk, aligned],
                       stdin=subprocess.DEVNULL, check=True)
        inspect(aligned, version, code)
        subprocess.run(["apksigner", "sign", "--ks", keystore, "--ks-type", "PKCS12",
                        "--ks-pass", "stdin", "--v4-signing-enabled", "false",
                        "--out", signed, aligned], check=True)
        verify(signed, digest)
        inspect(signed, version, code)
        os.link(signed, out)  # Publish without overwriting a concurrent build.
    print(hashlib.sha256(out.read_bytes()).hexdigest(), out.name)


if __name__ == "__main__":
    main()
