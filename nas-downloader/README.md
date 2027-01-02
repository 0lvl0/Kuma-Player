# 自建库下载服务

自建库下载服务使用 Python 3.12。播放器提交 ASMR.ONE 作品编号和所选文件后，服务会独立完成下载，再通知 Kikoeru 扫描入库。退出播放器不会停止任务。

服务按来源站点提供的文件树保存所选原档，保留文件名、目录层级和选中目录内的空目录。下载优先使用 `mediaDownloadUrl`，不会转码、解压、按格式去重或额外下载封面。来源信息、校验清单、选择范围和恢复状态保存在私有 SQLite 队列中。

## 启动

在 NAS 上推荐按[部署说明](../docs/nas-download.md)配置 [Docker Compose 模板](../deploy/nas-download/compose.yml)。若直接运行 Python 服务，先按下表设置环境变量，再进入 `nas-downloader` 目录执行以下命令。

```sh
python3.12 -m venv .venv
.venv/bin/pip install -r requirements.txt
.venv/bin/python -m nas_downloader
```

容器镜像的默认用户是 `1000:1000`，部署时可用 `user:` 改为 NAS 专用用户。这个用户需要对作品根、暂存根和状态目录有读写权限。正式入库的目录为 `0755`、文件为 `0644`，以便不同 UID 的 Kikoeru 读取；队列、密钥和未发布的暂存目录保持私有。

## 配置

| 环境变量 | 作用 |
|---|---|
| `NAS_LIBRARY_ROOT` | 必填，Kikoeru 扫描的作品根目录 |
| `NAS_STAGING_ROOT` | 必填，与作品目录同一文件系统、位于扫描范围外的暂存根 |
| `NAS_DATA_DIR` | SQLite 队列目录，默认 `/data`，必须在扫描范围外 |
| `NAS_DOWNLOAD_TOKEN_FILE` | 推荐，保存下载服务 Bearer token 的文件，至少 32 位随机 ASCII 字符 |
| `NAS_DOWNLOAD_TOKEN` | 不使用密钥文件时的替代变量；兼容 `NAS_API_TOKEN[_FILE]` |
| `NAS_DOWNLOAD_PROXY_URL` | 专用 HTTP/HTTPS 代理，必须显式包含端口，使用下载容器能访问的地址；支持 `_FILE` |
| `NAS_DOWNLOAD_ALLOW_DIRECT` | 设为 `1` 时允许在无显式代理的情况下直连 ASMR.ONE |
| `KIKOERU_URL` | Kikoeru 根地址。域名和公网地址必须用 HTTPS。HTTP 仅接受局域网 IPv4、IPv6 ULA（`fc00::/7`）、回环 IP 或 `100.64.0.0/10` 内的 IP，例如 `http://[fd00::20]:12345`。原先用 Docker 服务名直连 HTTP 的部署须在升级前更改 |
| `KIKOERU_USERNAME` | 扫描账号；Number178 当前版本要求 `admin`，不能用普通账号发起扫描 |
| `KIKOERU_PASSWORD_FILE` | Kikoeru 密码文件；也支持 `KIKOERU_PASSWORD` |
| `ASMR_TOKEN_FILE` | 可选，访问受登录限制内容的 ASMR token；不发送给独立媒体域名 |
| `ASMR_API_URL` | 后台连通性探测使用的节点，默认 `https://api.asmr-200.com` |
| `ASMR_MEDIA_HOSTS` | 按需追加精确域名，用逗号分隔。默认包含 API 主机以及 `raw.kiko-play-niptan.one`、`fast.kiko-play-niptan.one`、`large.kiko-play-niptan.one`，不接受通配符 |
| `HOST` / `PORT` | 监听地址和端口，默认 `0.0.0.0:8092`。直接运行 Python 服务时，可将 `HOST` 设为本机 IPv6 ULA（如 `fd00::20`）或 `::1`，不加方括号。Compose 模板用 `NAS_BIND_IP` 指定宿主机地址 |
| `KIKOERU_SCAN_TIMEOUT` | 每次扫描确认等待秒数，默认 180，部署示例为 600。前两次超时各等 5 分钟重试，连续三次超时后等待手动重试 |

单个任务使用提交的 `sourceUrl` 读取作品和文件树，且仅接受内置的四个 ASMR API 节点。`ASMR_API_URL` 不会覆盖用户为该任务选中的节点。

**同一父目录只挂载一次。** 例如将共同父目录挂载成 `/storage`，作品为 `/storage/library`，暂存为 `/storage/.kuma-download-staging`。分开挂载可能使原子重命名返回 `EXDEV`，即使两个目录在同一块硬盘上。暂存目录必须位于所有 Kikoeru 扫描范围之外。作品与暂存目录不能互相包含、使用符号链接或跨文件系统。

未选择直连时，必须填写专用代理。已设置代理的请求始终使用该代理。下载器忽略系统代理环境变量。Kikoeru 通过单独的连接访问，禁止重定向；ASMR 媒体只接受精确白名单内的 HTTPS 主机，每次重定向重新检查。应只在 `ASMR_MEDIA_HOSTS` 中添加实际核验的官方媒体域名。

## HTTP 协议

除 `/health` 外，全部接口要求 `Authorization: Bearer <下载服务token>`。不启用浏览器 CORS，不记录请求路径、token、密码或代理详情。

同一地址从首次失败起 60 秒内连续 8 次验证失败，后续请求会收到 HTTP 429，直到窗口结束。`Retry-After` 标明剩余秒数。限速期间即使填入正确令牌也需等待。

默认按直连 IP 限速，同一反代后的用户会共享额度。可将 `NAS_TRUSTED_PROXY_IP` 设为下载服务实际看到的单个代理 IPv4 地址，让不同客户端分别计数。仅在此地址专属可信代理、且代理会将 `X-Forwarded-For` 覆盖为单个客户端 IP 时启用。缺失、无效、多值或来自其他连接的转发头均按直连 IP 计数。不要信任共享的 Docker 网关。此项与控制下载出站流量的 `NAS_DOWNLOAD_PROXY_URL` 相互独立。

| 方法和路径 | 请求 / 返回 |
|---|---|
| `GET /health` | 仅返回 `{"ok":true}`。版本号请通过已认证的 `/api/status` 获取 |
| `GET /api/status` | 缓存的代理、ASMR API、Kikoeru、目录和剩余空间状态，立即返回 |
| `GET /api/jobs` | 直接返回任务数组 |
| `POST /api/inventory` | `{ "workId": "RJ123456" }`，返回作品目录、Kikoeru 收录情况和已有任务 |
| `POST /api/preview` | `{ "workId": "RJ123456", "sourceUrl": "https://api.asmr-200.com" }`；返回文件/目录路径、大小和 `manifestId`，不返回媒体 URL |
| `POST /api/jobs` | 提交 `workId`、`sourceUrl`、`manifestId` 和 `selectedPaths: ["目录/文件.wav", "目录/子目录"]`，返回任务。**同时省略后两个字段会下载整部作品。** |
| `POST /api/jobs/:id/pause` | `{}`；返回暂停任务 |
| `POST /api/jobs/:id/retry` | `{}`；恢复暂停、失败或等待扫描的任务 |

客户端类型定义位于 `src/shared/nasDownload.ts`。错误格式为 `{ "error": "已脱敏的具体原因" }`。状态接口返回后台探测缓存。`proxyOnline` 表示代理端口可达，`sourceOnline` 表示按所选网络方式读取 ASMR API 成功。若状态正常但下载失败，请单独检查媒体节点和 Range 请求。

任务状态为 `failed` 或 `scan_pending` 时，`retryInSeconds` 表示距下一次自动重试的秒数。值为 `0` 表示已到期或正在扫描，`null` 表示需手动重试。旧版服务可能省略该字段，播放器仍可定时查询。

取得文件清单后，`succeededFiles` 表示已下载且通过单文件校验的数量，与独立服务的 `completedFiles` 一致。`failedFiles` 只统计本轮下载失败的文件。独立服务按顺序下载，遇到无法继续的文件就停下，后面尚未尝试的文件仍待下载。重试会清零失败数，复核并跳过已下载的有效文件。查重、发布或扫描出错不会增加文件失败数。旧服务、历史失败记录或尚无清单的任务可能省略相应计数。

所选文件中仍有大小未知的项时，任务的 `totalBytes` 返回 `0`，`downloadedBytes` 仍显示实际已下载的字节数。此时可以按文件数展示进度。所有大小确认后，服务会返回完整总字节数。

### 库存查重与兼容性

**请同步更新播放器和自建库下载服务。** 使用 Compose 时，更新源码后在原 `deploy/nas-download` 目录运行 `docker compose up -d --build downloader`，保留 `.env`、`private`、`state`、作品和暂存目录。旧服务仅按名称判断本地目录是否存在。若目录命中而 Kikoeru 未确认收录，新播放器会提示「旧版下载服务未核实媒体文件」。

查重接口 `POST /api/inventory` 在本地找到可识别的媒体文件（`inLibrary: true`）或 Kikoeru 已收录（`indexed: true`）时返回 `state: "exists"`。两项都为 `false` 时返回 `missing`，其余情况返回 `unknown`。`destination` 是作品根下的相对路径。查重和预览不会创建任务或请求远端媒体内容。

新服务按下表返回本地检查结果。即使 Kikoeru 已收录，也可单独查看 `mediaStatus` 判断本地路径的情况。

| `mediaStatus` | `inLibrary` | 本地检查结果 |
| --- | --- | --- |
| `present` | `true` | 找到可读、非空的普通音视频文件 |
| `placeholder` | `null` | 同名路径已存在，未找到符合条件的文件，例如空目录、零字节文件或仅含附件的目录 |
| `link` | `null` | 发现符号链接，未确认有可用媒体 |
| `unreadable` | `null` | 无法完整检查目录，例如权限不足或运行环境不支持安全遍历 |
| 省略 | `false` | 没有匹配的路径 |

本地检查按扩展名识别 WAV、MP3、FLAC、M4A、OGG、MP4、WebM 和 MKV，不解码，跳过隐藏项和 `@eaDir`，不跟随符号链接。服务不会覆盖冲突路径。核对目录、链接、挂载和权限后，点击「重新检查库存」。因路径冲突失败的任务可手动重试。

### 预览与文件选择

预览中的 `entries` 包含 `{path,type:"file"|"directory",size:number|null}`，未知大小用 `null` 表示，汇总为 `totalFiles`、已知大小之和 `totalBytes` 与 `unknownSizeFiles`。路径严格区分目录边界，选择 `SE` 包含 `SE/01.wav`，不包含 `SE追加/01.wav`。选择必须至少包含一个文件，空数组、未知路径、绝对路径和 `..` 等无效路径会拒绝。

文件和目录合计最多 50000 项，超限返回 HTTP 400 和 `manifest_limit` 错误码。播放器最多接收 8 MiB 的响应。每次最多选择 50000 个路径，整个 JSON 请求体上限为 1 MiB，选择较多文件时建议直接勾选父目录。

`manifestId` 是作品编号、来源节点和完整路径/类型/大小/校验值的稳定摘要，不包含易过期的签名 URL。提交时重新读取来源清单并核对摘要，清单变化返回 HTTP 400，要求重新预览，不自动扩大范围。网络读取不持有任务操作锁，因此慢速预览不会阻塞其他任务的暂停操作。同编号且摘要及所选路径集合相同的提交幂等；不同范围（包括全量与部分下载之间）返回 HTTP 409，原任务不变。目录选择与逐个叶文件选择即使结果等价，也保守视为不同范围。

## 任务行为

- 先通过 Kikoeru 作品接口查重，再按 RJ 编号查找已有目录。查重失败时停止下载。部分版本在作品不存在时返回 HTTP 500，此时通过精确 RJ 搜索和总数再次确认。只有有效的空结果才继续。已有作品返回 `exists`，不补写、不覆盖。
- 元数据 `id` 必须与任务编号一致；元数据 `source_id` 和文件叶节点显式提供的 `work.id`、`work_id`、`work.source_id` 也会核对，格式无效或归属不符时整单停止。缺少可选身份字段仍兼容；`original_workno` 是关联原作，不替换目标版本。
- 队列按 RJ 编号去重，忽略大小写和前导零。服务一次下载一个作品中的一个文件。暂停会保留进度，重启后仍暂停。其他未完成的任务按原选择范围恢复。
- 每个文件每轮最多尝试三次。连接中断、超时及 HTTP 429/5xx 会保留断点，每 5 分钟自动重试。路径、权限、完整性、配置及 HTTP 401/403 等错误需手动处理。
- 上游提供独立的 `sha256` 或 `md5` 时，按实际暂存长度尝试续传并校验整份文件。已收齐的暂存文件可先在本机校验。ASMR 的 `hash` 通常是作品或文件编号，不能用作内容摘要。
- 重启时会核对正在下载的临时文件实际占用的空间，避免把已写入但尚未记录的字节再算一次。即使预留空间足够，每次写入前仍会检查剩余空间。
- 只有 ETag 或 Last-Modified 时，暂停或断线后会记录已下载部分的校验值。恢复时先核对本机字节，再请求剩余内容。旧任务或意外断电后若无法核对断点，或上游不支持续传、文件版本变化，会重新下载该文件。
- 媒体地址返回 HTTP 401、403、404 或 410 时，每个文件在本轮重试期间最多向原来源重新读取一次清单。核对原下载范围后，仅更新未完成文件的地址。地址变化且没有独立校验值时，该文件会从头下载。
- 每个完成文件记录本地 SHA-256，重试时检查已完成文件；提交前再核对全体文件。缺少下载地址、字节不足、摘要不符或空间不足时不会发布作品，也不会标记完成。
- 正式目录名固定为 `RJ编号`，其中仅有原始文件树。服务不创建 `.kuma-source`、`.kuma-import.json` 或其他标记；若来源本身包含这些名称，则按原档完整保留。大小、SHA-256、来源和目录清单保存于私有 SQLite。
- 使用内核禁止覆盖的原子重命名移入正式目录；已有同名目录或同编号目录均保留，暂存也保留。重命名前持久化 `publicationIdentity: {device, inode}`；如果在重命名之后、数据库更新之前崩溃，通过该目录身份和全量文件/目录及 SHA-256 核验恢复扫描，不需要作品内标记，也不重复下载。
- 升级下载服务后，未发布的任务会重新获取清单并保留匹配的进度。只有全部原档校验通过后，才会移除暂存区内能确认由下载器生成的额外封面和辅助文件。发现未知文件或目录结构冲突时会停止发布，保留暂存内容。服务不会自动清理已发布作品。迁移时须先核验全部原档，再更新私有任务清单及目录身份。
- `scan_pending` 表示文件已发布，Kikoeru 尚未确认收录。临时断网、限流时每 5 分钟自动重试。连续三次等待收录超时后，服务保留文件和提示，重启也不会继续重扫。请检查作品是否包含可识别的音轨、挂载路径是否正确，再点击重试。目录被替换、原档校验失败、权限或配置异常也需人工处理。手动重试会重置超时次数并验证原档，只有 Kikoeru 能读取对应作品后才为 `completed`。
- 最后一次目录查重期间仍能查看和暂停任务。发布前再次核对暂停状态，发布并核验成功后只移除空的 `parts` 和任务暂存目录。未知文件和符号链接均保留。
- HTTP 服务最多同时处理 32 个连接。其中预览、查重和按选择提交合计最多 6 个并发查询。收到 HTTP 503 时请稍后重试。

## Kikoeru 扫描接口

下载器适配 Number178/kikoeru-express `alpha`（`number17/kikoeru` 的上游代码）的 Socket.IO 2.x / Engine.IO 3。通过 `POST /api/auth/me` 登录后，Socket.IO 使用查询参数 `auth_token` 鉴权。收到 `success` 后发送 `PERFORM_SCAN`，再轮询 `GET /api/work/:id` 确认作品。REST API 的 `token` 查询参数不适用于 Socket.IO。

扫描客户端使用 `python-socketio==4.6.1` 和 `python-engineio==3.14.2`，只启用 HTTP polling。升级 Socket.IO 主版本前，请核对上游的[扫描事件](https://github.com/Number178/kikoeru-express/blob/alpha/socket.js)、[登录路由](https://github.com/Number178/kikoeru-express/blob/alpha/routes/auth.js)和[版本依赖](https://github.com/Number178/kikoeru-express/blob/alpha/package.json)。

## 测试

```sh
PYTHONPATH=. .venv/bin/python -m unittest discover -s tests -v
```

测试使用临时目录、模拟服务和本机 HTTP 端口，不下载真实作品。Windows 会跳过依赖 POSIX 的文件系统用例。要验证目录权限、符号链接处理、目录同步及禁止覆盖的原子重命名，请在 Linux 或 NAS 容器中运行完整测试。
