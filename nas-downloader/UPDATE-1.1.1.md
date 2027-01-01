# NAS 下载服务 1.1.1

播放器和 NAS 下载服务分别更新。

- Kikoeru 连续三次未确认收录后，任务保留在「文件已保存，等待入库」。服务重启后也不会继续自动重扫。
- 检查作品音轨和挂载路径后，点击「重试入库」。服务会清零超时次数并核验已发布的文件，无需重复下载。
- 新下载和到期重试都有任务时交替执行。网络中断和限流仍会自动重试。

## 更新已有容器

先备份配置和队列数据库。将压缩包解到单独目录，用其中的 `nas-downloader/` 更新原项目的下载器源码。保留原部署的 `.env`、`private/`、`state/`、作品与暂存目录。包内的 Compose 文件和环境变量示例供对照使用。

进入原项目的 `deploy/nas-download/` 目录，先检查 `.env` 中的 `KIKOERU_URL`。如果使用 HTTP 加域名或 Docker 服务名，请改成 HTTPS 地址，或使用容器能访问的可信局域网 IP 和端口。再运行以下命令。

```sh
docker compose up -d --build --no-deps downloader
```

检查 `/health` 返回 `ok: true`，通过已认证的 `/api/status` 确认版本为 `1.1.1`，再核对原有任务。首次部署见[配置说明](../docs/nas-download.md)。
