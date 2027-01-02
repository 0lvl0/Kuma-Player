# 在本机或 NAS 部署音声漫画

只在当前设备看视频，直接点「音声漫画 → 本地音声漫画 → 添加文件夹」即可。电脑直接读取原目录，手机和平板将视频复制到本机。需要在多台设备上共用作品库时，可部署音声漫画服务，通过「远程音声漫画」连接。

首次使用推荐[下载独立服务包 0.3.3](https://github.com/0lvl0/Kuma-Player/releases/download/v0.3.3/Kuma-Voice-Comic-0.3.3.zip)，按[发布页](https://github.com/0lvl0/Kuma-Player/releases/tag/v0.3.3)的 `SHA256SUMS` 核对文件。解压后在 `voice-comic/` 中操作，详细步骤见[使用文档](../web/guide/articles/comics.md)。

- **只在本机使用**　安装 Node.js 24 和 FFmpeg，运行 `node start-local.mjs`，按提示填写已有视频目录。密钥从终端提示的文件中读取。终端显示的回环地址仅供这台电脑连接，播放时请保持终端运行。
- **在 NAS 上共享**　将 `config.example` 复制为 `.env`，填写视频目录和局域网 IP，再运行 `docker compose up -d --build --wait`。使用 `docker compose exec voice-comic cat /data/api-token` 查看访问密钥。

视频留在原处即可。请直接选择实际目录。旧导入脚本生成的符号链接目录无法由服务扫描。

## 从源码启动

请使用 [0.3.3 完整源码](https://github.com/0lvl0/Kuma-Player/archive/refs/tags/v0.3.3.zip)和 Docker Compose v2 或更新版本。构建时需要仓库根目录的文件，请完整解压。使用上方独立服务包时，可直接跳到[连接播放器](#连接播放器)。

有 Python 3 时可在项目根目录运行 `python3 deploy/setup.py`，按[初始化工具说明](getting-started.md#音声漫画和自建库下载)准备配置。也可进入源码目录手动配置。已有部署请保留配置、项目名和数据卷。

```sh
cd deploy/voice-comic
test -e .env || cp .env.example .env
```

在 `.env` 填写两个值。

| 配置项 | 填写内容 |
| --- | --- |
| `VOICE_COMIC_SOURCE` | NAS 上**已存在**的漫画目录绝对路径。容器中的 `node` 用户（UID 1000）需要读取文件和遍历目录的权限。 |
| `VOICE_COMIC_BIND_IP` | 局域网直连时，填写 NAS 的局域网 IP。反向代理运行在 NAS 宿主机时，可保留默认的 `127.0.0.1`。 |

`VOICE_COMIC_PORT` 默认使用 `8080`，可改成 NAS 上的空闲端口。在同一目录启动并查看健康状态。

```sh
docker compose up -d --build
docker compose ps
docker compose exec voice-comic cat /data/api-token
```

最后一条命令显示访问密钥，请妥善保管。

## 连接播放器

1. 首次在「设置 → 音声漫画」点「选择来源」。已有入口时从侧栏或底栏打开「音声漫画」。
2. 点「远程音声漫画 → 连接服务」，填入服务地址和访问密钥，再点「连接服务」。今后要换地址，电脑点右上角的「切换入口」，手机和平板点「来源设置 → 切换入口」。
3. 首次建库或增删视频后，电脑点「更新作品目录」，手机和平板点「来源设置 → 更新作品目录」。这会让服务器重新扫描漫画文件夹，更新所有设备共用的目录。若没有此选项，切换到允许扫描的线路或联系管理员。

局域网地址格式为 `http://<NAS 的局域网 IP>:<宿主端口>`。公网访问请使用 HTTPS。在反向代理中转发 `Authorization` 和 `Range` 请求头，播放器填写代理的外部地址。

同一反代后的设备默认共享认证失败限额。若使用具有专用 IP 的反代，可按[反向代理说明](../server/README.md#反向代理)配置 `NAS_TRUSTED_PROXY_IP`，按设备来源 IP 分开计数。

## 升级已有服务

Docker 部署的作品目录以只读方式挂载。升级时先备份并保留原有 `.env`，更新服务文件后在原 Compose 项目目录运行 `docker compose up -d --build`，保留存放索引、封面缓存和令牌的 `comic-data` 命名卷。

升级后先检查挂载，再重新扫描远程目录。重新扫描会为视频和本地封面生成版本信息，同一路径替换文件后也需要重扫。反向代理要保留媒体地址的 `?v=` 参数，并转发确认空扫描使用的 `X-Kuma-Confirm-Empty` 请求头。

如果已有作品的资料库突然扫出零部，新版服务会保留原索引。请先检查挂载、权限和目录。只有确实移走了全部作品时，才点「清空索引…」并确认。服务会再次扫描，仍为空时才清空所有设备共用的索引。该保护不适用于部分目录缺失，详见[服务端说明](../server/README.md#扫描结果为空时)。

## 漫画目录怎么摆放

每个作品可用一个一级目录，也可直接把单个视频放在根目录。一级目录名或根目录视频文件名中带同一个 RJ、BJ、VJ 编号的多个版本会合并。服务可索引外挂字幕，当前播放器的漫画播放页暂不显示这类字幕。没有编号的视频也可以收录。可将 `cover.jpg`、`folder.png` 或 `front.webp` 放在作品目录内作为本地封面。扫描要求媒体目录中的文件与目录可直接访问，遇到符号链接会停止扫描并保留上一次成功的索引。

远程服务默认仅扫描本地文件，独立于播放器的「本地音声漫画 → 在线补全资料」。需要 DLsite 标题和封面时，在 `.env` 中设置 `VOICE_COMIC_ONLINE_METADATA=1`，重新运行 `docker compose up -d` 并扫描。启用后会将匹配的作品编号发送至 DLsite 的公开接口。必要时可填写容器可访问的 `DLSITE_PROXY_URL`。

需要在浏览器中播放时，见[可选网页端部署](../deploy/voice-comic-web/README.md)。

## 生成独立服务包

在开发电脑安装好 Node.js 24 和 Python 3，在仓库根目录执行 `npm ci --ignore-scripts` 和 `python3 tools/package-voice-comic.py`。输出为 `release/nas/Kuma-Voice-Comic-版本号.zip`。要保存到新路径，传入 `--output` 和完整文件名。打包时只读取项目提供的模板和代码，不包含实际部署配置、视频或访问密钥。
