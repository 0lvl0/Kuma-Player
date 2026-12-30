# NAS 作品下载服务

这是独立的 Python 3.12 后台服务。播放器提交 ASMR.ONE 作品编号后，NAS 按所选网络方式下载作品，再交给现有 Kikoeru 扫描；播放器退出不会停止任务。

服务只在作品目录保存来源文件树中的原档，保留原文件名、目录层级和全部文件类型。客户端可以先仓检、预览，再明确选择文件或目录；后台只请求并保存选中范围，选中目录内的空目录也会保留。旧客户端不提供选择时仍下载完整作品。优先使用 `mediaDownloadUrl`，不进行格式去重、转码或自动解压，不额外下载封面或生成作品内辅助文件。来源信息、校验清单、选择范围和恢复状态保存在私有 SQLite 队列中。这里的“完整”指来源站点当时提供的文件，不保证等于原始发行压缩包或原始发行音质。

## 启动

推荐使用仓库的 [NAS 部署模板](../deploy/nas-download/compose.yml)。模板提供直连和显式代理两种方式。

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
| `KIKOERU_URL` | NAS 现有 Kikoeru 根地址，可使用固定内网地址 |
| `KIKOERU_USERNAME` | 扫描账号；Number178 当前版本要求 `admin`，不能用普通账号发起扫描 |
| `KIKOERU_PASSWORD_FILE` | Kikoeru 密码文件；也支持 `KIKOERU_PASSWORD` |
| `ASMR_TOKEN_FILE` | 可选，访问受登录限制内容的 ASMR token；不发送给独立媒体域名 |
| `ASMR_API_URL` | 后台连通性探测使用的节点，默认 `https://api.asmr-200.com` |
| `ASMR_MEDIA_HOSTS` | 按需追加精确域名，用逗号分隔。默认包含 API 主机以及 `raw.kiko-play-niptan.one`、`fast.kiko-play-niptan.one`、`large.kiko-play-niptan.one`，不接受通配符 |
| `HOST` / `PORT` | 监听地址和端口，默认 `0.0.0.0:8092` |
| `KIKOERU_SCAN_TIMEOUT` | 每次扫描确认等待秒数，默认 180，部署示例为 600。前两次超时各等 5 分钟重试，连续三次超时后等待手动重试 |

单个任务使用提交的 `sourceUrl` 读取作品和文件树，且仅接受内置的四个 ASMR API 节点。`ASMR_API_URL` 不会覆盖用户为该任务选中的节点。

**同一父目录只挂载一次。** 例如将共同父目录挂载成 `/storage`，作品为 `/storage/library`，暂存为 `/storage/.kuma-staging`。不要为作品和暂存分别设置两个 bind mount：即使来源同盘，也可能使原子重命名返回 `EXDEV`。暂存目录不能处于 Kikoeru 的任何其他扫描根内；部署时需核对现有 Kikoeru 配置。服务会拒绝目录互相包含、符号链接路径或不同文件系统。

未选择直连时，必须填写专用代理。已设置代理的请求始终使用该代理。下载器忽略系统代理环境变量。Kikoeru 通过单独的连接访问，禁止重定向；ASMR 媒体只接受精确白名单内的 HTTPS 主机，每次重定向重新检查。应只在 `ASMR_MEDIA_HOSTS` 中添加实际核验的官方媒体域名。

## HTTP 协议

除 `/health` 外，全部接口要求 `Authorization: Bearer <下载服务token>`。不启用浏览器 CORS，不记录请求路径、token、密码或代理详情。

| 方法和路径 | 请求 / 返回 |
|---|---|
| `GET /health` | 无敏感信息的健康状态 |
| `GET /api/status` | 缓存的代理、ASMR API、Kikoeru、目录和剩余空间状态，立即返回 |
| `GET /api/jobs` | 直接返回任务数组 |
| `POST /api/inventory` | `{ "workId": "RJ123456" }`；返回 NAS 目录、Kikoeru 收录情况和已有任务 |
| `POST /api/preview` | `{ "workId": "RJ123456", "sourceUrl": "https://api.asmr-200.com" }`；返回文件/目录路径、大小和 `manifestId`，不返回媒体 URL |
| `POST /api/jobs` | 同预览请求，并同时提供 `manifestId`、`selectedPaths: ["目录/文件.wav", "目录/子目录"]`；返回任务。两字段均省略时兼容旧客户端全量下载 |
| `POST /api/jobs/:id/pause` | `{}`；返回暂停任务 |
| `POST /api/jobs/:id/retry` | `{}`；恢复暂停、失败或等待扫描的任务 |

客户端类型定义位于 `src/shared/nasDownload.ts`。错误为 `{ "error": "已脱敏的具体原因" }`。GET 状态使用独立后台探测缓存，不会因为外网异常阻塞客户端。`proxyOnline` 表示代理端口可达，`sourceOnline` 表示按所选网络方式读取 ASMR API 成功；两者均不代表所有媒体节点都可下载。实际部署验收仍需测试 API 和媒体 Range 请求。

仓检的 `state` 为 `exists`、`missing` 或 `unknown`：目录或索引任一命中即已存在，只有两项均明确不存在才为缺失；检查失败保留未知状态，不把失败当作未下载。`destination` 为作品根下的相对目录。仓检和预览不会创建下载任务或请求媒体内容。

预览中的 `entries` 包含 `{path,type:"file"|"directory",size:number|null}`，未知大小用 `null` 表示，汇总为 `totalFiles`、已知大小之和 `totalBytes` 与 `unknownSizeFiles`。路径严格区分目录边界，选择 `SE` 包含 `SE/01.wav`，不包含 `SE追加/01.wav`。选择必须至少包含一个文件，空数组、未知路径、绝对路径和 `..` 等无效路径会拒绝。

文件和目录合计最多 50000 项，超限返回 HTTP 400 和 `manifest_limit` 错误码。桌面端最多接收 8 MiB 的响应。每次最多选择 50000 个路径，整个 JSON 请求体上限为 1 MiB，选择较多文件时建议直接勾选父目录。

`manifestId` 是作品编号、来源节点和完整路径/类型/大小/校验值的稳定摘要，不包含易过期的签名 URL。提交时重新读取来源清单并核对摘要，清单变化返回 HTTP 400，要求重新预览，不自动扩大范围。网络读取不持有任务操作锁，因此慢速预览不会阻塞其他任务的暂停操作。同编号且摘要及所选路径集合相同的提交幂等；不同范围（包括全量与部分下载之间）返回 HTTP 409，原任务不变。目录选择与逐个叶文件选择即使结果等价，也保守视为不同范围。

## 任务行为

- 先通过 Kikoeru 作品接口查重，再按 RJ 编号查找 NAS 已有目录；失败时停止，不把查重失败当作“没有”。部分版本在作品不存在时返回 HTTP 500，此时通过精确 RJ 搜索和总数再次确认；只有有效的空结果才继续。已有作品返回 `exists`，不补写、不覆盖。
- 元数据 `id` 必须与任务编号一致；元数据 `source_id` 和文件叶节点显式提供的 `work.id`、`work_id`、`work.source_id` 也会核对，格式无效或归属不符时整单停止。缺少可选身份字段仍兼容；`original_workno` 是关联原作，不替换目标版本。
- SQLite 持久化队列；RJ 大小写和前导零归一后同一编号只会有一个任务，也识别旧版本记录中的前导零别名。已选范围及筛选后的原始清单在入队时保存，重启和重试保留原范围。一次下载一个作品、一个文件，文件失败先自动重试三次。连接中断、超时及 HTTP 429/5xx 会保留断点，每 5 分钟自动重试；路径、权限、完整性、配置及 HTTP 401/403 等错误等待手动处理。用户主动暂停后不会自动恢复。
- 有稳定 ETag、Last-Modified 或可信摘要时尝试 Range 续传；不支持续传或版本变化时重新下载该文件。每个文件验证声明长度，若提供独立 `sha256` / `md5` 字段则校验；ASMR 的 `hash` 通常是“作品/文件编号”，绝不当成内容摘要。
- 每个完成文件记录本地 SHA-256，重试时检查已完成文件；提交前再核对全体文件。缺少下载地址、字节不足、摘要不符或空间不足时不会发布作品，也不会标记完成。
- 正式目录名固定为 `RJ编号`，其中仅有原始文件树。服务不创建 `.kuma-source`、`.kuma-import.json` 或其他标记；若来源本身包含这些名称，则按原档完整保留。大小、SHA-256、来源和目录清单保存于私有 SQLite。
- 使用内核禁止覆盖的原子重命名移入正式目录；已有同名目录或同编号目录均保留，暂存也保留。重命名前持久化 `publicationIdentity: {device, inode}`；如果在重命名之后、数据库更新之前崩溃，通过该目录身份和全量文件/目录及 SHA-256 核验恢复扫描，不需要作品内标记，也不重复下载。
- 旧版本未发布任务会重新获取原始清单并保留匹配的下载进度；全部原档校验通过后，才删除本任务暂存区内已证明是旧工具生成且不属于原始清单的封面/辅助文件。未知文件或原始树结构冲突会停止发布并保留暂存。已发布旧作品只兼容验证和恢复，不自动清理其内容；迁移已发布作品须先核验全部原档，再更新私有任务清单及目录身份。
- `scan_pending` 表示文件已发布，Kikoeru 尚未确认收录。临时断网、限流时每 5 分钟自动重试。连续三次等待收录超时后，服务保留文件和提示，重启也不会继续重扫。请检查作品是否包含可识别的音轨、挂载路径是否正确，再点击重试。目录被替换、原档校验失败、权限或配置异常也需人工处理。手动重试会重置超时次数并验证原档，只有 Kikoeru 能读取对应作品后才为 `completed`。
- 最后一次目录查重期间仍能查看和暂停任务。发布前再次核对暂停状态，发布并核验成功后只移除空的 `parts` 和任务暂存目录。未知文件和符号链接均保留。
- HTTP 服务最多同时处理 32 个连接。其中预览、仓检和按选择提交合计最多 6 个并发查询，以便保留任务控制能力。超出上限会返回 HTTP 503，稍后可以重试。
- 暂停会保留下载进度；服务重启恢复未完成任务；用户主动暂停的任务重启后仍暂停。

## Kikoeru 扫描兼容依据

当前适配 Number178/kikoeru-express `alpha`（`number17/kikoeru` 的上游代码）的 Socket.IO 2.x / Engine.IO 3：登录 `POST /api/auth/me`，Socket.IO 使用 `socketio-jwt-auth` 规定的查询参数 `auth_token` 鉴权，收到 `success` 后发送 `PERFORM_SCAN`，随后轮询 `GET /api/work/:id` 确认作品。REST API 的 `token` 查询参数不适用于这个 Socket.IO 中间件。没有使用不存在的 Kikoeru `/api/admin/scan` HTTP 路由。


核验来源：[socket.js](https://github.com/Number178/kikoeru-express/blob/alpha/socket.js)、[登录路由](https://github.com/Number178/kikoeru-express/blob/alpha/routes/auth.js)、[版本依赖](https://github.com/Number178/kikoeru-express/blob/alpha/package.json)。扫描客户端固定 `python-socketio==4.6.1`、`python-engineio==3.14.2`，仅使用 HTTP polling；升级 Kikoeru Socket.IO 主版本时需重新验证适配。

## 测试

```sh
PYTHONPATH=. .venv/bin/python -m unittest discover -s tests -v
```

测试仅使用构造的字节数据、临时目录、模拟 ASMR/Kikoeru 适配器和本机 HTTP 端口，不下载真实作品。覆盖仅原档发布、原始同名隐藏文件、旧暂存安全迁移、无标记的发布崩溃恢复、目录身份和摘要验证、完整附件与空目录、断点续传、暂停恢复、查重及禁止覆盖、真实 EIO3 鉴权握手与扫描确认，以及跨用户可读的发布权限。

选择下载测试还覆盖 SE/无 SE、MP3/WAV 混合选择的真实合成字节请求，目录边界、变化的清单、未知大小、并发范围冲突、旧客户端兼容、编号别名和 SQLite 重启恢复。Windows 可以运行纯选择、状态持久化、合成字节下载及 HTTP 协议测试；依赖 POSIX 目录描述符、no-follow、目录 fsync 和内核禁止覆盖重命名的发布测试会明确跳过。发布前仍须在 Linux/NAS 容器运行完整测试，不能将 Windows 通过视为这些文件系统保证的验证。
