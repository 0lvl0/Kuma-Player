#!/usr/bin/env python3
"""Check every uncompressed APK member locally. Exit 0 clean, 1 findings, 2 unreadable."""
import argparse
import json
import lzma
import re
import sys
import zipfile
import zlib


def markers(*values, flags=0):
    # Non-overlapping matches avoid counting both alignments of one UTF-16 string.
    return re.compile(b"|".join(
        re.escape(value.encode(encoding))
        for value in values
        for encoding in ("ascii", "utf-16-le", "utf-16-be")
    ), flags)


PATTERNS = {
    "user_path": markers("/Users/", "/home/", "\\Users\\", flags=re.I),
    "build_path": markers("/private/tmp/", "/private/var/folders/", "/var/folders/",
                          "/Applications/Xcode.app/", "/.gradle/caches/",
                          "/.codex/worktrees/", "/.cargo/registry/", "/.rustup/toolchains/",
                          "\\.cargo\\registry\\", "\\.rustup\\toolchains\\"),
    "private_key": markers("-----BEGIN PRIVATE KEY-----", "-----BEGIN ENCRYPTED PRIVATE KEY-----",
                           "-----BEGIN RSA PRIVATE KEY-----", "-----BEGIN EC PRIVATE KEY-----",
                           "-----BEGIN OPENSSH PRIVATE KEY-----"),
}
SIGNING_FILE = re.compile(
    r"(?:\.(?:jks|jceks|keystore|p12|pfx|pkcs12|pk8|p8|pkcs8|pem|key|mobileprovision)|"
    r"(?:^|/)(?:key|keystore|signing)\.properties|(?:^|/)id_(?:rsa|ecdsa|ed25519))$", re.I
)


def scan(findings, label, *parts):
    for category, pattern in PATTERNS.items():
        count = sum(1 for part in parts for _ in pattern.finditer(part))
        if count:
            findings.append({"entry": label, "category": category, "count": count})


def inspect_apk(path):
    findings = []
    entries = size = 0
    with zipfile.ZipFile(path) as apk:
        for index, member in enumerate(apk.infolist(), 1):
            name = member.orig_filename.replace("\\", "/")
            encoded = ("/" + name).encode("utf-8")
            signing = bool(SIGNING_FILE.search(name))
            # Never echo a path containing a finding or a suspicious member name.
            safe = (not signing and not any(p.search(encoded) for p in PATTERNS.values())
                    and re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_./+-]*", name)
                    and ".." not in name.split("/"))
            label = name if safe else f"member#{index}"
            if signing:
                findings.append({"entry": label, "category": "signing_file", "count": 1})
            data = apk.read(member)  # Decompress and validate CRC, including duplicate names.
            entries += 1
            size += len(data)
            scan(findings, label, encoded, member.comment, member.extra, data)
            del data
        scan(findings, "archive-comment", apk.comment)
    return {"entries": entries, "bytes": size,
            "hits": sum(f["count"] for f in findings), "findings": findings}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("apk")
    args = parser.parse_args()
    try:
        report = inspect_apk(args.apk)
    except (OSError, zipfile.BadZipFile, RuntimeError, ValueError, EOFError, zlib.error, lzma.LZMAError):
        print("APK unreadable or incomplete. Privacy check failed.", file=sys.stderr)
        return 2
    print(json.dumps(report, indent=2))
    return int(bool(report["hits"]))


if __name__ == "__main__":
    sys.exit(main())
