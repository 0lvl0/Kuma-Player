# NAS 媒体服务

播放器的「本地音声漫画」可以直接添加文件夹。「远程音声漫画」可连接电脑或 NAS 上的[独立漫画服务](../docs/voice-comic-import.md)。使用 [Compose 模板](../deploy/voice-comic/README.md)时，媒体目录只读挂载，索引和访问密钥保存在数据卷中。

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

## 升级音声漫画服务

空目录保护和媒体版本信息需要升级音声漫画服务。按[部署说明](../docs/voice-comic-import.md)在原 Compose 项目中重新构建，保留 `comic-data` 卷。服务启动时会自动为旧索引添加版本字段。确认媒体目录挂载正常后，打开播放器的「远程音声漫画」，电脑点「更新作品目录」，手机和平板点「来源设置 → 更新作品目录」，为现有文件生成版本信息。当前线路不支持扫描时，播放器会隐藏该操作。请用「切换入口」选择允许扫描的线路。

同一路径替换文件后需要再次扫描。音声漫画和通用媒体服务都会生成 `mediaVersion` 和 `coverVersion`，客户端据此刷新变化的媒体和本地封面，沿用原有作品和续播记录。版本值根据文件大小、时间戳等属性生成。使用反向代理时，保留媒体和图片 URL 上的 `?v=` 参数。请求的版本与文件不符时服务会返回 HTTP 404，客户端需要刷新目录后重试。旧客户端不带版本参数时仍可读取当前文件。

### 扫描结果为空时

已有作品的音声漫画索引在扫描结果为零部时会保留。先检查挂载、目录和权限，恢复后再点「更新作品目录」。如果确实已移走全部作品，可点击「清空索引…」并确认。服务会重新扫描，仍然为空时才清空共享索引。媒体文件和各设备的播放记录会保留。这项保护只处理全部作品消失的情况，部分目录缺失时仍会按扫描结果更新索引。

使用 API 时，从 `GET /api/admin/scan/status` 读取 `emptyScan.workCount`（保留的作品数）和 `emptyScan.id`（本次空结果的确认码）。用户确认后，将该码作为 `X-Kuma-Confirm-Empty` 请求头再次提交 `POST /api/admin/scan`。反向代理需转发此请求头。新扫描开始或服务重启后，旧确认码失效，重复使用会返回 HTTP 409。
