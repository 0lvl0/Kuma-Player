# Kuma Player 官网与使用文档

Kuma Player 是一款跨平台音声播放器，支持电脑、手机和平板。你可以从本地文件开始听，也可以浏览 ASMR.ONE，或连接自建的 Kikoeru 资料库。字幕、播放队列、收藏和最近播放都在播放器里。家中有 NAS 时，还可以选好文件，让独立的下载服务保存作品并请求 Kikoeru 扫描。

本站面向使用者。主程序的源码、开发说明、安装包和个人配置都不进入网站构建。[安装指南](articles/install.md)包含 Mac 本机临时签名、iPhone 和 iPad 个人自签步骤，以及可复制给 Agent 的安装模板。

## 预览

已生成的站点可以直接打开 `dist/index.html`，文档首页为 `dist/wiki/index.html`。使用相对链接，站点可放在域名根目录或子路径。离线模式下搜索和站内导航都能使用，访问外部参考资料需要网络。

重新生成时，在仓库根目录执行以下命令。开发环境使用 Node.js 24。依赖只安装在 `web/guide` 内。

```sh
npm --prefix web/guide ci --ignore-scripts
npm --prefix web/guide run build
```

如需 HTTP 预览，以下命令会重新构建，并使用 Python 3 在本机 4178 端口提供静态页面。只读取生成的 `dist` 目录。

```sh
npm --prefix web/guide run preview
```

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

## 发布前检查

1. 核对每个平台的版本、Build、系统要求、处理器架构、签名和安装结果。只给实际可用的包添加下载地址和 SHA-256，用未登录浏览器试下。安装页和 FAQ 的当前状态要同时更新。Mac 要区分临时签名与 Apple 公证，iPhone 和 iPad 要实测个人签名、安装与续期。
2. 下载服务与漫画服务现阶段由测试包提供者单独提供。开放部署前，准备能独立使用的服务包或镜像，并在干净环境走通首次运行、保存、入库和升级。网页不需要访问主仓库。
3. 以演示账号复测「首次播放」「保存到 NAS」和「等待入库」，对照更新截图。确认页面不含私人信息，外部参考链接仍可用。
4. 运行构建，预览电脑和手机布局。发布时仅上传审核后的 `dist/` 内容，保留 `assets` 内字体和图标的许可文件。网站不要求更改主仓库可见性。

## 素材

- 应用图标来自当前工程的 `src-tauri/icons/icon.png`。播放器画面的示例封面使用 `src/renderer/assets/kuma-dusk.jpg`。
- 日夜湖畔插画和四个来源图标按 Kuma 的小熊形象制作。正文中的安装和连接示例使用虚构服务地址。
- Nunito 使用 OFL 1.1，Phosphor Icons 使用 MIT 授权，随构建保留各自许可。站点运行时无需第三方字体或脚本服务。
