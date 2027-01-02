"""Prepare a fresh Kuma Compose project on the Docker host. Never start containers."""
import getpass
import ipaddress
import os
from pathlib import Path
import secrets
import subprocess
import sys
import tempfile
from urllib.parse import urlsplit


ROOT = Path(__file__).resolve().parent
LAN = tuple(map(ipaddress.ip_network, ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "fc00::/7")))


def ask(label, default=""):
    answer = input(label + (f" [{default}]" if default else "") + " ").strip() or default
    if not answer or any(c in answer for c in "'\r\n\\\0"):
        raise ValueError("请填写非空内容，不含单引号、换行或反斜杠。")
    return answer


def is_lan(ip):
    return not getattr(ip, "scope_id", None) and any(ip in net for net in LAN)


def address(value):
    if value.startswith("[") and value.endswith("]"):
        ip = ipaddress.IPv6Address(value[1:-1])
    else:
        ip = ipaddress.ip_address(value)
    if not is_lan(ip):
        raise ValueError("请填写局域网 IPv4、IPv6 ULA 或 Tailscale 私网 IP。")
    # Both Compose's host:port mapping and the player URL need IPv6 brackets.
    return f"[{ip}]" if ip.version == 6 else str(ip)


def server_url(value):
    explicit = "://" in value
    if not explicit:
        authority, slash, path = value.partition("/")
        value = authority + slash + path.replace(" ", "%20")
    raw = value if explicit else "https://" + value
    u = urlsplit(raw)
    if (u.scheme not in ("http", "https") or not u.hostname or u.username is not None or
            u.password is not None or "?" in raw or "#" in raw or u.port == 0 or u.netloc.endswith(":") or
            any(c.isspace() for c in raw) or u.hostname in ("localhost", "127.0.0.1", "::1")):
        raise ValueError("请输入容器可访问的 Kikoeru 根地址，不含登录信息或查询参数。")
    if u.scheme == "http":
        address(u.hostname)
    elif not explicit:
        try:
            ip = ipaddress.ip_address(u.hostname)
        except ValueError:
            if all(c in "0123456789." for c in u.hostname):
                raise ValueError("请填写完整的 IP 地址。") from None
        else:
            if u.port != 443 and is_lan(ip):
                raw = "http://" + value
    return raw.rstrip("/")


def directory(raw, download):
    path = Path(raw)
    if not path.is_absolute() or not path.is_dir() or path.resolve() != path or path == Path("/"):
        raise ValueError("请选择部署主机上已有的真实目录，使用绝对路径并避开符号链接。")
    if path == ROOT or path in ROOT.parents or ROOT in path.parents:
        raise ValueError("媒体目录和部署目录需要分开。")
    if download:
        parent = path.parent
        stage = parent / ".kuma-download-staging"
        if (parent == Path("/") or parent == ROOT or parent in ROOT.parents or path == stage or
                stage.is_symlink() or (stage.exists() and not stage.is_dir()) or
                path.stat().st_dev != parent.stat().st_dev or
                (stage.exists() and stage.stat().st_dev != parent.stat().st_dev)):
            raise ValueError("请选择独立媒体父目录下的作品子目录，暂存区须在同一文件系统。")
        if not all(os.access(p, os.W_OK | os.X_OK) for p in (parent, path)):
            raise ValueError("当前用户需能写入作品目录和上一级目录。")
    return path


def check_fresh(project, download):
    targets = [project / ".env"]
    if download:
        targets.extend([project / "private", project / "state"])
    if project.is_symlink() or any(p.exists() or p.is_symlink() for p in targets):
        raise ValueError("已有配置、下载数据或链接。已停止，原文件保持不变。")

def prepare(project, values, password=None):
    check_fresh(project, password is not None)
    env_file = project / ".env"
    private = project / "private"
    state = project / "state"
    # Validate the real template before writing any persistent state. No credentials in .env.
    if any(key in os.environ for key in values):
        raise ValueError("终端里已有同名环境变量，可能覆盖新配置。请先移除这些变量。")
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=project, prefix=".env.") as draft:
        draft.writelines(f"{key}='{value}'\n" for key, value in values.items())
        draft.flush()
        subprocess.run(["docker", "compose", "--env-file", draft.name, "config", "--quiet"],
                       cwd=project, check=True)
        if password is not None:
            state.mkdir(mode=0o700)
            private.mkdir(mode=0o700)
            secrets_dir = private / "downloader"
            secrets_dir.mkdir(mode=0o700)
            for name, value in (("api-token", secrets.token_hex(32)), ("kikoeru-password", password)):
                with (secrets_dir / name).open("x", encoding="utf-8") as f:
                    os.fchmod(f.fileno(), 0o600)
                    f.write(value + "\n")
        # Link instead of replacing a configuration created by a concurrent run.
        os.link(draft.name, env_file)


def main():
    os.umask(0o077)
    choice = ask("准备哪项服务？输入 1 选择音声漫画，输入 2 选择独立下载服务。")
    if choice not in ("1", "2"):
        raise ValueError("请填写 1 或 2。")
    download = choice == "2"
    project = ROOT / ("nas-download" if download else "voice-comic")
    check_fresh(project, download)
    ip = address(ask("部署主机的局域网 IPv4 或 IPv6 ULA 地址"))
    port = int(ask("服务对外端口", "8092" if download else "8080"))
    if not 1 <= port <= 65535:
        raise ValueError("端口范围为 1 至 65535。")
    path = directory(ask("Kikoeru 扫描的作品目录" if download else "漫画视频目录"), download)
    password = None
    if download:
        if os.geteuid() == 0:
            raise ValueError("下载容器沿用执行用户的权限，请用能写入作品目录的普通用户运行。")
        url = server_url(ask("Kikoeru 地址，IPv6 请加方括号。局域网 IP 默认使用 HTTP，域名默认使用 HTTPS"))
        account = ask("有扫描权限的 Kikoeru 用户名", "admin")
        values = dict(NAS_UID=os.getuid(), NAS_GID=os.getgid(), NAS_BIND_IP=ip, NAS_DOWNLOAD_PORT=port,
                      NAS_STORAGE_PARENT=path.parent, NAS_LIBRARY_SUBDIR=path.name, NAS_DOWNLOAD_ALLOW_DIRECT=1,
                      KIKOERU_URL=url, KIKOERU_USERNAME=account)
        print(f"下载容器可写入 {path.parent}。请确认只包含媒体数据，且 Kikoeru 不扫描同级暂存区。")
        print(f"下载服务将从 ASMR.ONE 直接下载作品，再通知 Kikoeru（{url}）扫描入库。")
    else:
        values = dict(VOICE_COMIC_SOURCE=path, VOICE_COMIC_BIND_IP=ip, VOICE_COMIC_PORT=port,
                      VOICE_COMIC_ONLINE_METADATA=0)
        print(f"漫画目录 {path} 只读挂载。请确认容器用户 UID 1000 可读。")
    service = "设置 → 独立下载服务" if download else "音声漫画 → 远程音声漫画"
    print(f"在播放器的「{service}」中填写 http://{ip}:{port}。只生成配置，不启动容器。")
    print("服务启动后，点「添加」，填入地址和下载服务的 API 令牌，再点「保存下载设置」。" if download else
          "服务启动后，点「连接服务」，填入地址和漫画服务的访问密钥。已有连接时，电脑点「切换入口 → 添加」，手机和平板点「来源设置 → 切换入口 → 添加」。")
    if input("确认生成？[y/N] ").strip().lower() != "y":
        return
    if download:
        if not sys.stdin.isatty():
            raise ValueError("请在交互终端输入密码。")
        password = getpass.getpass("Kikoeru 扫描账号密码（输入时隐藏） ")
        if not password.strip() or password.strip() != password:
            raise ValueError("密码不能为空或含首尾空格。")
    prepare(project, values, password)
    print(f"配置已通过 Compose 校验。在项目根目录运行下列命令启动，然后在可信终端查看密钥。\n"
          f"cd deploy/{project.name}\ndocker compose up -d --build")
    print("cat private/downloader/api-token" if download else "docker compose exec voice-comic cat /data/api-token")


if __name__ == "__main__":
    try:
        main()
    except (KeyboardInterrupt, EOFError):
        sys.exit("已取消。")
    except (ValueError, OSError, subprocess.CalledProcessError) as error:
        sys.exit(f"没有启动服务。{error}")
