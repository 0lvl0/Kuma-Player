# NAS 下载服务 1.1.0 更新说明

本更新增加按作品编号仓检、下载前文件树预览与文件/目录选择。下载器只请求和保存选中的原档；不会按音频格式擅自去重，也不会生成作品内辅助文件。

- `/api/inventory` 查询作品目录、Kikoeru 索引和已有任务；检查失败保留“未知”。
- `/api/preview` 返回路径、类型、大小和稳定清单标识；预览不下载媒体。
- 新客户端必须将清单标识与非空选择一起提交。目录包含其后代，`SE` 不会匹配 `SE追加`；来源清单变化时拒绝提交。
- 已选范围和筛选后的清单保存在私有 SQLite 中，暂停、重试和重启不扩大范围。
- 同编号、同清单和同路径集合的提交返回原任务；不同范围返回 HTTP 409，原任务不变。旧客户端省略选择仍请求全量，已有旧任务保持原规则。

更新包按项目根目录组织。先备份已有配置与状态，再更新 `nas-downloader/` 源码。保留实际 `.env`、`private/`、`state/`、暂存与作品目录；包内 `deploy/nas-download/` 仅是部署示例，不能直接代替已配置的 Compose。

确认实际部署结构后，从原 Compose 目录仅重建下载器：

```sh
docker compose up -d --build --no-deps downloader
```

检查 `/health` 与 `/api/status` 的版本为 `1.1.0`。Windows 播放器和 NAS 服务分别更新，安装播放器不会自动更新 NAS 容器。

本地 Windows 验证：82 项测试，39 项通过、43 项 POSIX 文件系统相关测试明确跳过。选择范围、真实合成字节下载、HTTP 协议、SQLite 重启恢复和 Engine.IO 3 握手通过；仅使用模拟来源、临时目录和回环端口。发布前仍需在 Linux 环境运行完整测试，验证 no-follow、目录 fsync、权限和原子禁止覆盖发布：

```sh
cd nas-downloader
PYTHONPATH=. python -m unittest discover -s tests -v
```
