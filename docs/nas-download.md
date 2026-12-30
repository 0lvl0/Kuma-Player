# 将 ASMR.ONE 的作品保存到 NAS

“保存到 NAS”是独立的可选功能。播放和浏览 Kikoeru、ASMR.ONE，或部署音声漫画，仅需各自的服务。

新用户默认关闭 NAS 下载。升级前已经连接下载服务的用户会保留原有入口。关闭开关会隐藏连接设置、任务列表和作品详情中的「保存到 NAS」，并停止刷新任务。已保存的连接会保留，NAS 上的下载可以继续。

首次部署可在 NAS 的项目根目录运行 `python3 deploy/setup.py`，按[初始化工具说明](getting-started.md#音声漫画和-nas-下载)准备配置。已有配置或需自定义代理时，请按下文操作。

## 配置下载服务

1. 将项目源码放在 NAS 上，进入 `deploy/nas-download`，复制 `.env.example` 为 `.env`。
2. 填入下载服务容器使用的 UID/GID、Kikoeru 管理账号、容器能访问的 Kikoeru 服务根地址。回环地址在下载容器中指向容器自身。Kikoeru 需支持 Number178 的 Socket.IO 2.x 扫描 API，普通浏览使用的账号可能没有扫描权限。
3. `NAS_STORAGE_PARENT` 填作品目录和暂存目录的共同父目录，`NAS_LIBRARY_SUBDIR` 填作品子目录名。服务需要对这两个目录有写权限，暂存目录须位于扫描范围之外。只挂载必要的父目录。
4. 选择监听地址和端口。局域网直连时将 `NAS_BIND_IP` 改成 NAS 的局域网 IP。仅由宿主机反代访问时保留回环地址。
5. 在 Compose 目录生成独立令牌，并把 Kikoeru 密码写入 `private/downloader/kikoeru-password`。让容器使用的 UID/GID 可以读取密钥、写入 `state` 和暂存目录。

```sh
umask 077
mkdir -p private/downloader state
# 仅首次生成，已有令牌时保留。
test -e private/downloader/api-token || openssl rand -hex 32 > private/downloader/api-token
```

6. 运行 `docker compose up -d --build`。在播放器「设置」中开启「NAS 下载」，点击「添加」，输入服务根地址和独立令牌，点击「保存 NAS 设置」。HTTP 局域网地址请用具体 IP，公网映射请使用 HTTPS。

容器的根文件系统只读，状态与作品仍写入原挂载目录。`/tmp` 使用最多 32 MiB 的临时内存。默认内存上限为 768 MiB，特别大的清单或多用户同时预览时可按 NAS 的实际余量调整 `NAS_DOWNLOAD_MEMORY`。新下载与到期重试交替调度。网络中断或等待收录超时后，服务会在 5 分钟后重试。连续三次等待收录超时后，任务保留在待扫描列表。请检查音轨和挂载路径后手动重试，已发布的文件无需重新下载。目录归属、文件校验、认证或配置错误需要先修复，再手动重试。
7. 在 ASMR.ONE 作品详情点击「保存到 NAS」，选择文件并确认。任务由 NAS 执行，关掉播放器后仍可继续。作品写入成功后，服务会向 Kikoeru 请求扫描。「等待入库」表示文件已保存，可在 Kikoeru 扫描后重试确认。

下拉菜单决定新任务提交到哪台 NAS，下方只显示该服务的任务。读取失败时自动刷新会暂停，已提交的任务仍由 NAS 处理。请确认播放器可以访问所选地址，再点击「刷新任务」。通过「编辑 → 移除连接」可在确认后移除本机保存的当前连接，NAS 上的文件和任务都会保留。

示例已选择 NAS 直连 ASMR.ONE。需要代理时，填写下载容器能访问的 `NAS_DOWNLOAD_PROXY_URL`。设置了代理后，服务会一直使用该代理。要求必须走代理的部署可设 `NAS_DOWNLOAD_ALLOW_DIRECT=0`，这样漏填代理时会停止请求。

目录结构、断点续传、完整性校验和接口细节见[下载器说明](../nas-downloader/README.md)。升级时保留 `.env`、`private`、`state`、媒体和暂存目录，重新构建下载容器即可。
