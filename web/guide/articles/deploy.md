# 在 NAS 上部署下载服务

这篇写给管理 NAS 的人。目标是让播放器提交任务、NAS 保存文件，最后在 Kikoeru 搜到新作品。

> 拿到服务地址和令牌的听众可以跳过本页，直接[设置 NAS 下载](nas.md)。这份指南以局域网、首次部署和直连 ASMR.ONE 为例。

## 开始前准备 {#prepare}

先确认你已有可用的 [Kikoeru 服务](kikoeru.md#host)，并在服务端成功扫描过作品。当前下载器按 Number178 的 Socket.IO 2.x 扫描接口适配，请准备有扫描权限的账号。普通听众无需知道扫描密码。

- NAS 上有 Python 3 和 [Docker Compose](https://docs.docker.com/compose/install/)，可使用 `docker compose` 命令。请用有权运行 Compose、读写媒体目录的普通用户，初始化工具拒绝用 root 配置下载。
- 取得和这版播放器配套的服务部署文件。请向测试包提供者索取，本站未提供服务包。在 NAS 上展开后，应能找到 `deploy/setup.py`、`deploy/nas-download/compose.yml` 和 `nas-downloader/Dockerfile`。仅复制 Compose 文件无法构建。
- 记录播放器能访问的下载地址、下载容器能访问的 Kikoeru 地址，以及 Kikoeru 扫描的实际目录。

在包含 `deploy` 的项目根目录中执行以下只读检查。

```sh
python3 --version
docker compose version
ls deploy/setup.py deploy/nas-download/compose.yml nas-downloader/Dockerfile
```

## 规划目录和地址 {#layout}

示例 NAS 的局域网地址为 `192.168.1.20`。Kikoeru 对外端口是 `12345`，下载服务使用 `8092`。所有示例值都需要按你的设备替换。

```text
/volume1/
├─ apps/Kuma/
│  ├─ deploy/
│  └─ nas-downloader/
└─ audio/
   ├─ library/
   └─ .kuma-download-staging/
```

部署文件放在 `apps/Kuma`，作品放在单独的 `audio` 下。提前建好 `/volume1/audio/library`，让运行用户能写入该目录和上一级 `audio`。服务会在旁边创建暂存区 `.kuma-download-staging`。

暂存区和作品目录必须位于同一文件系统，避免符号链接。模板会把整个 `audio` 作为一个可写挂载交给下载容器，所以其中只应包含相关媒体。

若 Kikoeru 运行在容器里，它看到的作品路径可能是 `/usr/src/kikoeru/VoiceWork`。初始化时填 **NAS 宿主机上的实际路径**，在本例中是 `/volume1/audio/library`。别把整个 `audio` 加入扫描范围。

## 生成首次配置 {#setup}

在项目根目录的交互终端运行初始化工具。

```sh
python3 deploy/setup.py
```

| 提问 | 本例怎样填 |
| --- | --- |
| 准备哪项服务 | 输入 `2` 选择 NAS 下载 |
| NAS 的局域网 IPv4 地址 | `192.168.1.20` |
| 服务对外端口 | 回车用 `8092`，被占用时改成空闲端口 |
| Kikoeru 扫描的作品目录 | `/volume1/audio/library` |
| Kikoeru 地址 | `192.168.1.20:12345`，容器必须能访问 |
| 扫描账号 | 输入有扫描权限的用户名，按自己的服务设置确认 |

在下载容器中，`127.0.0.1` 指向下载容器自身。局域网请用真实 IP，有域名时使用完整 HTTPS 服务根地址，不要把密码拼进网址。

核对工具列出的可写范围和播放器地址，确认无误后输入 `y`。在隐藏输入提示下输入扫描账号密码。工具会校验模板、写入配置、生成下载令牌。**这一步结束时，容器还没有启动。**

若提示已有配置或数据，请保留现有文件，直接查看[升级与维护](#maintenance)。不要删除 `private` 或 `state` 来重复初始化。

## 启动并验证 {#launch}

从项目根目录运行。首次构建需要 NAS 能拉取基础镜像和依赖。

```sh
cd deploy/nas-download
docker compose config --quiet
docker compose up -d --build
docker compose ps
```

确认 `downloader` 正在运行。从同一局域网打开本例的 `http://192.168.1.20:8092/health`，确认能收到健康响应。它只能说明下载服务可达，入库仍要单独验证。

在刚才的 `deploy/nas-download` 目录中，通过自己的可信终端查看令牌。

```sh
cat private/downloader/api-token
```

1. 在播放器[添加下载服务](nas.md#connect)，填 `192.168.1.20:8092` 和刚刚生成的令牌。不要在聊天、公开截图或问题报告里发送令牌、密码或配置文件。
2. 点「检测」，按[状态表](nas.md#check)检查网络、Kikoeru、作品目录和空间。
3. 选一部体积小、资料库中还没有且允许你保存的作品，确认勾选范围后提交。等任务显示「已入库」，再去 Kikoeru 按 RJ 编号找到并试播它。

## 代理与端口 {#network}

默认模板允许直接访问 ASMR.ONE。要走独立代理，在 `deploy/nas-download/.env` 填 `NAS_DOWNLOAD_PROXY_URL`，使用容器可达的 HTTP 或 HTTPS 地址，带明确端口。必须经代理时同时设 `NAS_DOWNLOAD_ALLOW_DIRECT=0`。改动后在 Compose 目录运行 `docker compose up -d` 并重新检测。

局域网直连使用 NAS 的局域网 IP。只有宿主机上的反向代理需要接入时，可以把 `NAS_BIND_IP` 配为 `127.0.0.1`。限制可访问服务的网络范围，别把明文令牌或管理端口直接暴露在公网。需要远程访问时使用受控的 HTTPS 入口。参阅 [Docker 端口发布说明](https://docs.docker.com/engine/network/port-publishing/)。

## 升级与维护 {#maintenance}

升级前暂停任务，备份现有 `.env`、`private`、`state` 和媒体目录，保留同盘暂存区。更新程序文件时保留以上数据和原有路径。在原 Compose 项目目录验证配置，重新构建后复查任务与已有作品。

```sh
docker compose config --quiet
docker compose up -d --build
docker compose ps
```

- **容器反复退出**。在 Compose 目录运行 `docker compose logs --tail=50 downloader`，只在自己机器上检查错误。先核对运行账号和文件权限。
- **检测成功，实际下载失败**。状态探测只检查部分接口，仍要验证 NAS 能访问该作品的实际媒体节点。
- **文件在，作品查不到**。检查 Kikoeru 的读取权限、扫描范围和账号，再看[等待入库的处理方式](nas.md#import)。
