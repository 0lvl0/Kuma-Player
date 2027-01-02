# Kuma 音声漫画服务

[下载部署包](https://github.com/0lvl0/Kuma-Player/releases/download/v0.3.2/Kuma-Voice-Comic-0.3.2.zip)，解压后进入 `voice-comic` 目录，按下方两种方式任选一种。已有服务地址和密钥可直接在播放器里连接。使用仓库源码构建时，请看[源码部署说明](https://github.com/0lvl0/Kuma-Player/blob/main/docs/voice-comic-import.md)。

开发版可点「本地音声漫画 → 添加文件夹」。连接服务时，打开「音声漫画 → 远程音声漫画 → 连接服务」。连接后，电脑点「更新作品目录」，手机和平板点「来源设置 → 更新作品目录」。下方播放器步骤对应已发布的 0.3.2。

## 只在当前电脑上看

1. 安装 Node.js 24 和 FFmpeg，确保在终端执行 `ffprobe -version` 能看到版本号。
2. 在解压后的目录运行 `node start-local.mjs`，按提示粘贴已有视频目录的完整路径。保留这个终端窗口。
3. 用文本编辑器打开终端提示的密钥文件，复制其中的密钥。进入「设置 → 音声漫画」，填入终端显示的完整地址（默认 `http://127.0.0.1:8080`）和密钥。保存连接后打开「音声漫画」，点「扫描 NAS 目录」。这一步扫描的是刚才指定的电脑目录。

按 Ctrl+C 停止服务。下次选同一目录会沿用原密钥和索引。端口被占用时可用 `node start-local.mjs "视频目录的完整路径" 8081`。本机启动器只允许当前电脑连接，不会自动联网补全元数据。

## 在 NAS 上运行，供局域网内的设备使用

NAS 需要 Docker 和 Docker Compose v2，首次构建需要联网下载基础镜像和 FFmpeg。只需上传并解压部署包，已有视频留在原处。

1. 将 `config.example` 复制为 `.env`。填写 `VOICE_COMIC_SOURCE`（NAS 上真实视频目录的绝对路径）和 `VOICE_COMIC_BIND_IP`（NAS 的局域网 IP）。默认端口为 8080。确认容器用户 UID 1000 能进入目录并读取文件。
2. 在 `compose.yaml` 所在目录执行以下命令。最后一条只在自己的终端运行，不要分享密钥。

```sh
docker compose config --quiet
docker compose up -d --build --wait
docker compose exec voice-comic cat /data/api-token
```

3. 在播放器的「设置 → 音声漫画」里填写 NAS 的局域网 IP、端口及密钥。保存连接后打开「音声漫画」，点「扫描 NAS 目录」。

同一局域网的其他设备使用同一地址和密钥。部署目录与视频目录分开放置。已有安装升级前请备份并保留原配置、项目名和 `comic-data` 数据卷。

## 文件摆放

一个一级目录对应一部作品。单个视频也可以放在根目录。封面可用 `cover.jpg`、`folder.png` 或 `front.webp`。相同 RJ、BJ 或 VJ 编号的版本会归到同一作品。扫描器不接受符号链接，请直接选原始视频目录。

[使用文档](https://0lvl0.github.io/Kuma-Player/wiki/comics.html) · [服务端源码](https://github.com/0lvl0/Kuma-Player/tree/v0.3.2/server) · [启动器与打包工具](https://github.com/0lvl0/Kuma-Player/tree/main/deploy/voice-comic) · AGPL-3.0-only
