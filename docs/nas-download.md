# 将 ASMR.ONE 的作品保存到 NAS

在 ASMR.ONE 作品详情中选好文件后，NAS 会接手下载并通知 Kikoeru 扫描入库。仅需浏览和播放时，可以跳过下载服务。

首次部署可在 NAS 的项目根目录运行 `python3 deploy/setup.py`，按[初始化工具说明](getting-started.md#音声漫画和-nas-下载)准备配置。按工具提示启动容器后，直接[连接播放器](#连接播放器)。需要手动配置时，请按下文操作。

## 配置下载服务

1. 将项目源码放在 NAS 上，进入 `deploy/nas-download`。如果还没有 `.env`，复制 `.env.example` 为 `.env`。
2. 填入下载服务容器使用的 UID/GID、Kikoeru 管理账号和容器能访问的 `KIKOERU_URL`。公网和域名请用 HTTPS。可信内网可填 `http://192.168.1.20:8888`，使用 Docker 服务名的 HTTP 地址也需要改为具体私网 IP 或 HTTPS。回环地址在下载容器中指向容器自身。Kikoeru 需支持 Number178 的 Socket.IO 2.x 扫描 API，普通浏览使用的账号可能没有扫描权限。
3. `NAS_STORAGE_PARENT` 填作品目录和暂存目录的共同父目录，`NAS_LIBRARY_SUBDIR` 填作品子目录名。服务需要对这两个目录有写权限，暂存目录须位于扫描范围之外。只挂载必要的父目录。
4. 局域网直连时将 `NAS_BIND_IP` 改成 NAS 的局域网 IP。使用 IPv6 ULA 时，确认 Docker 支持该地址的端口映射，在 `.env` 中写 `NAS_BIND_IP=[fd00::20]`。若 Kikoeru 也使用 IPv6，确认容器能访问 `KIKOERU_URL`，例如 `http://[fd00::20]:12345`。仅由宿主机反代访问时保留回环地址。`NAS_DOWNLOAD_PORT` 默认为 `8092`。代理后的设备默认共享认证失败限额。要分开计数，请先核对[可信代理配置](../nas-downloader/README.md)中的 `NAS_TRUSTED_PROXY_IP` 说明。
5. 示例配置允许直连 ASMR.ONE。使用代理时，填写下载容器能访问的 `NAS_DOWNLOAD_PROXY_URL`，服务会始终使用该代理。若必须走代理，设 `NAS_DOWNLOAD_ALLOW_DIRECT=0`，漏填代理时服务会停止请求。
6. 在 Compose 目录运行以下命令生成下载服务的独立令牌。

```sh
umask 077
mkdir -p private/downloader state
# 仅首次生成，已有令牌时保留。
test -e private/downloader/api-token || openssl rand -hex 32 > private/downloader/api-token
```

将 Kikoeru 扫描账号的密码写入 `private/downloader/kikoeru-password`。确保容器使用的 UID/GID 可以读取密钥、写入 `state` 和暂存目录，再运行 `docker compose up -d --build`。

## 连接播放器

1. 在播放器「设置」中开启「NAS 下载」，填写下载服务根地址和 `private/downloader/api-token` 中的令牌。局域网 HTTP 地址请用具体 IP，公网请使用 HTTPS。
2. 点击「验证并启用」或「保存 NAS 设置」。添加多台 NAS 后，从下拉菜单选择目标设备，下方只显示该服务的任务。
3. 在 ASMR.ONE 作品详情点「保存到 NAS」，选择文件并确认。关掉播放器、关闭「NAS 下载」或移除本机连接，都不会中断 NAS 上已提交的任务。

## 任务与入库

- 新版下载服务会检查同名目录里是否有非空、可读取的音视频文件。如果只有附件、路径包含链接或目录不可读，请先核对 NAS 挂载与权限，再点「重新检查库存」。播放器也会提示旧版服务尚未核实的同名目录。详见[库存查重与兼容性](../nas-downloader/README.md#库存查重与兼容性)。
- 任务列表读取失败时，播放器会暂停自动刷新。恢复连接后点「刷新任务」。
- 下载断网或等待收录超时后，服务会在 5 分钟后重试。连续三次等待收录超时后，任务会停在「文件已保存，等待入库」。检查音轨和挂载路径后点「重试入库」，无需重复下载。
- 遇到目录归属、文件校验、认证或配置错误时，先修复问题再手动重试。

容器的根文件系统只读，状态与作品写入挂载目录。`/tmp` 最多使用 32 MiB 临时内存。默认内存上限为 768 MiB，预览大型文件清单或多人同时使用时可按 NAS 的实际余量调整 `NAS_DOWNLOAD_MEMORY`。

目录结构、断点续传、完整性校验和接口细节见[下载器说明](../nas-downloader/README.md)。升级时保留 `.env`、`private`、`state`、媒体和暂存目录，重新构建下载容器即可。
