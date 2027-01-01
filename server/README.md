# NAS 媒体服务

播放器的「音声漫画」使用[音声漫画 Compose 项目](../deploy/voice-comic/README.md)，由它配置只读媒体挂载、索引卷与访问令牌。

`server/docker-compose.example.yml` 用于本机开发通用媒体 API，宿主机只发布到回环接口。通用模式和音声漫画模式首次启动时会在数据卷创建 `/data/api-token`，也可以通过 `NAS_API_TOKEN_FILE` 指定已有令牌文件。`voice-comic-test` 模式必须指定该文件。

除 `/health` 外，所有 API 默认要求请求头 `Authorization: Bearer <令牌>`。本机测试可将请求头直接从容器送入 curl，避免把令牌写入命令历史。

```sh
docker compose -f server/docker-compose.example.yml exec -T nas-media-server cat /data/api-token \
  | sed 's/^/Authorization: Bearer /' | curl -fsS -H @- http://127.0.0.1:8080/api/library/summary
```

只有直接监听 `127.0.0.1` 或 `::1` 的通用开发进程可显式设置 `NAS_ALLOW_UNAUTHENTICATED_LOOPBACK=1`。不要将它接到反向代理。配置了令牌文件时始终验证令牌。容器内部监听 `0.0.0.0`，不允许关闭认证。

开启认证时，同一地址从首次失败起 60 秒内连续 8 次验证失败，后续请求会收到 HTTP 429，直到窗口结束。`Retry-After` 标明剩余秒数。限速期间即使填入正确令牌也需等待。

作品列表和详情中的 `rootPaths` 为空数组。资源地址默认采用 `/api/...` 路径。音声漫画模式始终返回路径，播放器会拼接已保存的服务前缀。

## 反向代理

通用媒体 API 挂在子路径或需要绝对资源地址时，设置 `PUBLIC_BASE_URL` 为完整外部地址，例如 `https://media.example.org/library`。代理转发时去掉 `/library` 前缀，保留 `Authorization` 和 `Range`。这样音频 HLS 清单也会带上正确的外部路径。未设置或沿用旧占位值 `http://127.0.0.1` 时，服务返回 `/api/...` 路径。

默认按直连 IP 限速，同一代理后的用户会共享额度。如果需要按客户端分别限速，可设置 `NAS_TRUSTED_PROXY_IP` 为服务实际看到的**单个直连代理 IP**。仅在该地址专属可信代理、且代理会覆盖客户端传入的 `X-Forwarded-For` 时启用。例如单层 Nginx 使用 `proxy_set_header X-Forwarded-For $remote_addr;`。不要信任其他主机也能共用的 Docker 网关。来自其他地址的请求以及缺失、无效、多值的转发头都按直连 IP 计数。

## 接口

| 路径 | 用途 |
| --- | --- |
| `GET /health` | 健康检查 |
| `GET /api/library/summary` | 作品数量和服务类型 |
| `GET /api/works` | 目录、搜索和游标分页 |
| `GET /api/works/:id` | 作品详情 |
| `GET /api/assets/:assetId` | 索引中的图片 |
| `GET /api/media/:fileId` | 媒体流，支持 Range |
| `POST /api/admin/scan` | 启动扫描 |
| `GET /api/admin/scan/status` | 扫描状态 |
