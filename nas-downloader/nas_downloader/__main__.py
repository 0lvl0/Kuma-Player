import fcntl
import os
import signal
import sys
import threading

from .config import Config, DownloadError
from .safety import source_url
from .server import Server
from .store import Store
from .worker import Worker


def main():
    os.umask(0o077)
    try:
        config = Config.from_env()
        source_url(config.api_url)
        lock_fd = os.open(config.data / "service.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        try:
            fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise DownloadError("此状态目录已有一个下载服务在运行。") from None
        store = Store(config.data / "jobs.sqlite3")
        worker = Worker(config, store)
        server = Server((config.host, config.port), config, store, worker)
        def shutdown(*_):
            worker.stop.set()
            threading.Thread(target=server.shutdown, daemon=True).start()
        signal.signal(signal.SIGTERM, shutdown)
        signal.signal(signal.SIGINT, shutdown)
        worker.start()
        print("NAS 下载服务已启动。", flush=True)
        try:
            server.serve_forever(poll_interval=0.3)
        finally:
            worker.close()
            server.server_close()
            store.close()
            os.close(lock_fd)
    except (DownloadError, OSError, ValueError) as error:
        print(str(error) if isinstance(error, DownloadError) else "下载服务启动失败，请检查配置和目录权限。", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
