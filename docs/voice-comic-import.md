# 在 NAS 部署音声漫画

音声漫画是播放器的可选功能。已经能连接 Kikoeru 或 ASMR.ONE 的用户，可以在需要管理漫画时单独部署下面的服务。它读取漫画视频目录，给桌面端提供作品目录、封面、版本和视频流。

首次部署可在 NAS 的项目根目录运行 `python3 deploy/setup.py`，按[初始化工具说明](getting-started.md#音声漫画和-nas-下载)准备配置。已有配置或需自定义代理时，请按下文操作。

## 从源码启动

在 NAS 上下载本项目的完整源码。运行服务需要 Docker Compose v2 或更新版本。进入源码目录后运行以下命令。

```sh
cd deploy/voice-comic
cp .env.example .env
```

在 `.env` 填写两个值。

| 配置项 | 填写内容 |
| --- | --- |
| `VOICE_COMIC_SOURCE` | NAS 上**已存在**的漫画目录绝对路径。容器中的 `node` 用户（UID 1000）需要读取文件和遍历目录的权限。 |
| `VOICE_COMIC_BIND_IP` | 使用桌面局域网直连时，填写 NAS 的局域网 IP。反向代理运行在 NAS 宿主机时，可保留默认的 `127.0.0.1`。 |

`VOICE_COMIC_PORT` 默认使用 `8080`，可改成 NAS 上的空闲端口。在同一目录启动并查看健康状态。

```sh
docker compose up -d --build
docker compose ps
docker compose exec voice-comic cat /data/api-token
```

最后一条命令显示首次启动时在本机生成的访问令牌。打开播放器设置，启用「音声漫画」，点击「添加」，输入服务地址和令牌，保存连接。在音声漫画页面发起首次扫描。局域网地址格式为 `http://<NAS 的局域网 IP>:<宿主端口>`。有域名时，可将自己的 HTTPS 反向代理指向该服务并传递 Authorization 和 Range 请求头。桌面端填写外部入口，公网访问请使用 HTTPS。

索引、封面缓存和令牌都保存在该 Compose 项目的 `comic-data` 命名卷。升级时在原项目目录重复运行 `docker compose up -d --build`。需要保留数据时请保留命名卷。作品目录以只读方式挂载。容器通过自己的网络和数据卷运行，安装播放器或 Kikoeru 均不依赖它。

## 漫画目录怎么摆放

每个作品可用一个一级目录，也可直接把单个视频放在根目录。带同一个 RJ、BJ、VJ 编号的多个版本会合并，保留各自的视频、字幕和图片。没有编号的视频也可以收录。可将 `cover.jpg`、`folder.png` 或 `front.webp` 放在作品目录内作为本地封面。扫描要求媒体目录中的文件与目录可直接访问，遇到符号链接会停止扫描并保留上一次成功的索引。

默认仅扫描本地文件。需要 DLsite 标题和封面时，将 `VOICE_COMIC_ONLINE_METADATA=1` 后重新运行 `docker compose up -d` 并扫描。启用后会将匹配的作品编号发送至 DLsite 的公开接口。必要时可填写容器可访问的 `DLSITE_PROXY_URL`。

手机和平板需要浏览器入口时，见[可选网页端部署](../deploy/voice-comic-web/README.md)。
