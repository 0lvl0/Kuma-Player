# Kuma Player 官网与使用文档

在仓库根目录使用 Node.js 24 构建官网和使用文档。

```sh
npm --prefix web/guide ci --ignore-scripts
npm --prefix web/guide run build
```

打开 `web/guide/dist/index.html` 查看首页，或打开 `web/guide/dist/wiki/index.html` 查看文档。导航和搜索支持离线使用。

要通过 HTTP 预览，运行 `npm --prefix web/guide run preview`。该命令重新构建网站，并用 Python 3 在 `127.0.0.1:4178` 提供静态文件。

## 维护文章

| 文件 | 负责的内容 |
| --- | --- |
| [articles/start.md](articles/start.md)、[articles/install.md](articles/install.md) | 首次使用、平台条件与包的实际可用状态 |
| [articles/nas.md](articles/nas.md)、[articles/deploy.md](articles/deploy.md) | 听众连接下载器、管理员部署服务 |
| [articles/faq.md](articles/faq.md)、[articles/diagnostics.md](articles/diagnostics.md) | 常见问题和诊断 |
| [layout.mjs](layout.mjs) | 导航、文章顺序、官网介绍和页面模板 |
| [build.mjs](build.mjs) | Markdown、搜索索引、图片清单、站内链接和锚点检查 |
| [site.js](site.js)、[site.css](site.css) | 搜索、主题、图片预览、移动端和阅读样式 |

每篇文章的第一行是标题，第二段写一行摘要。每个二级或三级标题末尾写一个稳定的英文锚点，例如 `## 确认入库 {#import}`。FAQ 中三级标题自动变为折叠问答。正文中的站内链接使用 `[确认入库](nas.md#import)`。网页文件、目录、搜索和前后篇链接均在构建时生成。

新增文章时在 `layout.mjs` 的 `groups` 中登记。将经过检查的界面截图存入 `assets` 并在 `build.mjs` 中明确加入清单。截图使用播放器的界面组件和虚构数据，保留操作名称，不展示真实地址、账号、私有文件路径或令牌。仅使用可信维护者编写的 Markdown 进行构建。

## 发布检查

- 同步更新[安装指南](articles/install.md)和[常见问题](articles/faq.md)。核实系统要求、支持的架构、签名、下载地址与 SHA-256。
- 用未登录的浏览器验证下载。在电脑和手机上检查导航、搜索、图片与链接。部署说明用独立环境验证。
- 只发布 `dist/` 内的静态文件，保留 `assets/` 中的许可文件。

## 素材

- 应用图标来自当前工程的 `src-tauri/icons/icon.png`。播放器画面的示例封面使用 `src/renderer/assets/kuma-dusk.jpg`。
- 日夜湖畔插画和四个来源图标按 Kuma 的小熊形象制作。正文中的安装和连接示例使用虚构服务地址。
- Nunito 使用 OFL 1.1，Phosphor Icons 使用 MIT 授权，随构建保留各自许可。站点运行时无需第三方字体或脚本服务。
