"""Verify a signed update locally, then stream it to the SSH host's Python 3."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import sys
import tempfile


CHANNELS = ("stable", "beta")
PLATFORMS = {"macos": "dmg", "windows": "exe", "ios": "ipa", "android": "apk"}
MAX_FILE = 512 * 1024 * 1024


def manifest(text):
    envelope = json.loads(text)
    if len(text) > 65536 or envelope.keys() != {"payload", "signature"}:
        raise ValueError("签名清单格式无效。")
    info = json.loads(envelope["payload"])
    platform, version, build = info["platform"], info["version"], info["build"]
    if (not envelope["signature"] or info["channel"] not in CHANNELS or platform not in PLATFORMS
            or not re.fullmatch(r"(0|[1-9][0-9]{0,8})(\.(0|[1-9][0-9]{0,8})){2}", version)
            or type(build) is not int or not 1 <= build <= 0xffffffff):
        raise ValueError("更新清单的渠道、平台或版本号无效。")
    stem = f"KumaPlayer-{version}-{build}-{platform}"
    names = {"index.html", stem + "." + PLATFORMS[platform]}
    if platform == "macos":
        names.add(stem + ".app.tar.gz")
    files = info["files"]
    if names != files.keys() or not all(re.fullmatch("[0-9a-f]{64}", h) for h in files.values()):
        raise ValueError("更新目录或校验值不符合清单格式。")
    return info, (*map(int, version.split(".")), build)


def directory(path, mode=None):
    if path.resolve() != path.absolute():
        raise ValueError(f"目录不能包含符号链接或上级路径：{path}")
    if mode and not path.exists():
        directory(path.parent, 0o755)
        path.mkdir(mode=mode, exist_ok=True)
        path.chmod(mode)
    if not path.is_dir():
        raise ValueError(f"目录不存在：{path}")
    return path


def regular(path):
    if path.is_symlink() or not path.is_file() or not 0 < path.stat().st_size <= MAX_FILE:
        raise ValueError(f"文件类型或大小异常：{path}")
    return path


def verify(path, expected):
    digest = hashlib.sha256()
    with regular(path).open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    if digest.hexdigest() != expected:
        raise ValueError(f"文件 SHA-256 不匹配：{path.name}")


def receive(stream, www):
    # No tar extraction or user-supplied shell paths. The signed file list is
    # independently restricted to the exact filenames for this platform.
    import fcntl
    text, sizes = json.loads(stream.readline(512 * 1024))
    info, version = manifest(text)
    files = info["files"]
    if len(sizes) != len(files) or not all(type(n) is int and 0 < n <= MAX_FILE for n in sizes):
        raise ValueError("安装文件大小或数量异常。")
    staging = directory(www / ".kuma-updates-stage", 0o700)
    staging.chmod(0o700)
    with tempfile.TemporaryDirectory(dir=staging) as temp:
        folder = Path(temp) / "release"
        folder.mkdir()
        for name, size in zip(sorted(files), sizes):
            path = folder / name
            with path.open("xb") as target:
                while size:
                    block = stream.read(min(size, 1024 * 1024))
                    if not block:
                        raise ValueError("上传中断，保留原版本。")
                    target.write(block)
                    size -= len(block)
            path.chmod(0o644)
            verify(path, files[name])
        if stream.read(1):
            raise ValueError("上传包含未声明的数据。")
        pending = Path(temp) / "manifest.json"
        pending.write_text(text, encoding="utf-8")
        pending.chmod(0o644)
        folder.chmod(0o755)

        # Lock only the final compare and rename, after all bytes are verified.
        fd = os.open(staging / "publish.lock", os.O_CREAT | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            channel = directory(www / "kuma/updates/v1" / info["channel"], 0o755)
            pointer = channel / (info["platform"] + ".json")
            if os.path.lexists(pointer):
                old, current = manifest(regular(pointer).read_text(encoding="utf-8"))
                if (old["platform"] != info["platform"] or old["channel"] != info["channel"]
                        or current > version or (current == version and old != info)):
                    raise ValueError("禁止降级或替换同一版本的不同内容。")
            dest = directory(channel / info["platform"], 0o755) / f"{info['version']}-{info['build']}"
            if os.path.lexists(dest):
                # A retry after interruption between the two renames is safe.
                if {p.name for p in directory(dest).iterdir()} != files.keys():
                    raise ValueError("已有目录包含其他文件。")
                for name, sha in files.items():
                    verify(dest / name, sha)
            else:
                folder.rename(dest)
            pending.replace(pointer)
            print(f"已发布 {pointer}，版本 {dest.name}")


def main():
    parser = argparse.ArgumentParser(description="发布单个平台的 Kuma Player 更新。")
    parser.add_argument("--from", dest="source", type=Path, required=True, help="签名工具的 --out 目录")
    parser.add_argument("--channel", choices=CHANNELS, required=True)
    parser.add_argument("--platform", choices=PLATFORMS, required=True)
    parser.add_argument("--host", help="SSH 主机别名或 user@host")
    parser.add_argument("--identity", type=Path, help="可选的 SSH 身份文件")
    parser.add_argument("--dry-run", action="store_true", help="仅验证本地文件，不连接服务器")
    args = parser.parse_args()
    channel = directory(args.source / args.channel)
    text = regular(channel / (args.platform + ".json")).read_text(encoding="utf-8")
    info, _ = manifest(text)
    if info["channel"] != args.channel or info["platform"] != args.platform:
        raise ValueError("所选渠道或平台与签名清单不符。")
    subprocess.run(["node", "--input-type=module", "-e", """
        import { readFileSync } from 'node:fs'
        import { verifySignature } from './tools/desktop-update-release.mjs'
        const { payload, signature } = JSON.parse(readFileSync(0, 'utf8'))
        const key = JSON.parse(readFileSync('src-tauri/tauri.conf.json')).plugins.updater.pubkey
        verifySignature(payload, signature, JSON.parse(payload).version, key)
    """], cwd=Path(__file__).resolve().parents[1], input=text.encode(), check=True)
    folder = directory(channel / args.platform / f"{info['version']}-{info['build']}")
    paths = [folder / name for name in sorted(info["files"])]
    for path in paths:
        verify(path, info["files"][path.name])
    print(f"签名及文件校验通过 {folder}", flush=True)
    if args.dry_run:
        return
    if not re.fullmatch(r"(?:[\w.][\w.-]*@)?[\w.][\w.:-]*", args.host or "", re.ASCII):
        parser.error("请用 --host 指定 SSH 主机。")
    ssh = ["ssh", "-T", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes", "-oConnectTimeout=15"]
    if args.identity:
        ssh.extend(["-oIdentitiesOnly=yes", "-i", str(args.identity)])
    # Send this same receiver as a fixed command. Only data travels on stdin.
    remote = "python3 -I -c " + shlex.quote(Path(__file__).read_text(encoding="utf-8"))
    with subprocess.Popen([*ssh, args.host, remote], stdin=subprocess.PIPE) as proc:
        with proc.stdin as sink:
            sink.write((json.dumps([text, [p.stat().st_size for p in paths]]) + "\n").encode())
            for path in paths:
                with regular(path).open("rb") as source:
                    shutil.copyfileobj(source, sink)
        if proc.wait():
            raise ValueError("服务器未确认发布，请检查 SSH 输出和现有版本。")


if __name__ == "__main__":
    try:
        if sys.argv[0] == "-c":
            receive(sys.stdin.buffer, Path("/var/www"))
        else:
            main()
    except (OSError, ValueError, TypeError, KeyError, AttributeError, subprocess.CalledProcessError) as error:
        sys.exit(f"发布失败，{error}")
