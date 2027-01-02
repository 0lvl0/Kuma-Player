# Kuma Player 使用文档

在仓库根目录使用 Node.js 24 构建使用文档。

```sh
npm --prefix web/guide ci --ignore-scripts
npm --prefix web/guide run build
```

打开 `web/guide/dist/index.html` 即可查看文档目录。导航和搜索支持离线使用。

要通过 HTTP 预览，运行 `npm --prefix web/guide run preview`。该命令重新构建网站，并用 Python 3 在 `127.0.0.1:4178` 提供静态文件。

## 维护文章

| 文件 | 负责的内容 |
| --- | --- |
| [articles/start.md](articles/start.md)、[articles/install.md](articles/install.md) | 首次使用、平台条件与包的实际可用状态 |
| [articles/local.md](articles/local.md)、[articles/kikoeru.md](articles/kikoeru.md)、[articles/asmr.md](articles/asmr.md)、[articles/comics.md](articles/comics.md) | 导入本地文件、连接音声库、管理本地和远程音声漫画 |
| [articles/playback.md](articles/playback.md)、[articles/lists.md](articles/lists.md)、[articles/cache.md](articles/cache.md) | 播放手势、字幕、列表与离线文件 |
| [articles/nas.md](articles/nas.md)、[articles/deploy.md](articles/deploy.md) | Kikoeru 原生下载、独立下载服务的配置与部署 |
| [articles/faq.md](articles/faq.md)、[articles/diagnostics.md](articles/diagnostics.md) | 常见问题和诊断 |
| [layout.mjs](layout.mjs) | 文档导航、文章顺序和页面模板 |
| [build.mjs](build.mjs) | Markdown、搜索索引、图片清单、站内链接和锚点检查 |
| [site.js](site.js)、[site.css](site.css) | 搜索、主题、图片预览、移动端和阅读样式 |

每篇文章的第一行是标题，第二段写一行摘要。每个二级或三级标题末尾写一个稳定的英文锚点，例如 `## 确认入库 {#import}`。FAQ 中三级标题自动变为折叠问答。正文中的站内链接使用 `[确认入库](nas.md#import)`。网页文件、目录、搜索和前后篇链接均在构建时生成。

正文使用正式版的界面名称。加入「我喜欢的」或自建列表只保存关联。「缓存到本地」把文件保存在当前设备。「下载 → 保存到资源库」把 ASMR.ONE 作品交给 Kikoeru 或独立下载服务。保留 `nas.md` 文件名和已有英文锚点，确保播放器内的帮助链接及用户书签仍然有效。

新增文章时在 `layout.mjs` 的 `groups` 中登记。将经过检查的界面截图存入 `assets` 并在 `build.mjs` 中明确加入清单。截图使用播放器的界面组件和虚构数据，保留操作名称，不展示真实地址、账号、私有文件路径或令牌。仅使用可信维护者编写的 Markdown 进行构建。

## 部署到 GitHub Pages

[文档工作流](../../.github/workflows/pages.yml)只接受手动触发。构建和部署均限公开仓库的 `main` 分支。推送代码不会发布文档。

1. 仓库公开后，在 **Settings → Pages → Build and deployment → Source** 选择 **GitHub Actions**。
2. 在 **Settings → Environments** 中将 `github-pages` 的部署分支限制为 `main`。
3. 打开 **Actions → Publish user guide → Run workflow**，选择 `main`。只上传构建生成的 `web/guide/dist/`。
4. 打开部署任务输出的地址，检查文档目录、站内搜索和反馈入口。更新文档后重复第 3 步。

## 发布检查

- 正式版发布后，对照 GitHub Releases 的附件和 `SHA256SUMS`，更新 [build.mjs](build.mjs) 中的 `version` 与 `packages`、[安装与更新](articles/install.md)中的各平台链接和 Build、[常见问题](articles/faq.md)中的版本说明、[音声漫画包](articles/comics.md#folder)及[部署源码](articles/deploy.md#docker)的链接。
- 构建会离线核对各平台包、音声漫画包与校验清单的下载地址和显示名称。另行核对线上文件的可用性、签名状态、架构与 SHA-256。
- 用未登录的浏览器验证下载。在电脑和手机上检查导航、搜索、图片与链接。部署说明用独立环境验证。
- 只发布 `dist/` 内的静态文件，保留 `assets/` 中的许可文件。

## 素材

- 应用图标来自当前工程的 `src-tauri/icons/icon.png`。播放器截图中的示例封面使用 `build/Icon.icon/Assets/cream.png`。
- Nunito 使用 OFL 1.1，Phosphor Icons 使用 MIT 授权，随构建保留各自许可。站点运行时无需第三方字体或脚本服务。
