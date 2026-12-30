# NAS 媒体服务

桌面端的「音声漫画」使用[音声漫画 Compose 项目](../deploy/voice-comic/README.md)，该项目会自动配置只读媒体挂载、索引卷与访问令牌。

`server/docker-compose.example.yml` 供本机开发通用媒体 API 使用，宿主机只发布到回环接口。通用模式和正式漫画模式均默认对健康检查以外的 API 验证 Bearer 令牌。首次启动会在数据卷创建 `/data/api-token`，也可以通过 `NAS_API_TOKEN_FILE` 指定已有令牌文件。测试漫画模式仍要求显式提供文件。

旧的通用客户端升级时需要发送 `Authorization: Bearer <令牌>`。本机测试可将请求头直接从容器送入 curl，不把令牌写入命令历史。

```sh
docker compose -f server/docker-compose.example.yml exec -T nas-media-server cat /data/api-token \
  | sed 's/^/Authorization: Bearer /' | curl -fsS -H @- http://127.0.0.1:8080/api/library/summary
```

只有直接监听 `127.0.0.1` 或 `::1` 的通用开发进程可显式设置 `NAS_ALLOW_UNAUTHENTICATED_LOOPBACK=1`。不要将它接到反向代理。配置了令牌文件时始终验证令牌。容器内部监听 `0.0.0.0`，不允许关闭认证。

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
