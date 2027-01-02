# Kuma Player

Kuma Player 是一款跨平台音声播放器，支持 macOS、Windows、iOS、iPadOS 和 Android。你可以播放本地文件，连接自建的 Kikoeru 音声库，或直接浏览 ASMR.ONE。

[使用文档](https://0lvl0.github.io/Kuma-Player/) · [安装与个人签名](web/guide/articles/install.md) · [快速开始](docs/getting-started.md) · [播放与字幕](web/guide/articles/playback.md) · [更新日志](CHANGELOG.md) · [常见问题](web/guide/articles/faq.md) · [反馈与建议](https://github.com/0lvl0/Kuma-Player/issues/new/choose)

**[下载 Kuma Player 0.3.2](https://github.com/0lvl0/Kuma-Player/releases/tag/v0.3.2)**　Windows、macOS 和 Android 为 Build 3，iPhone 和 iPad 为 Build 4。安装前请按[安装指南](web/guide/articles/install.md)选择对应文件并核对 SHA-256。安装后可在「设置 → 软件更新」查看版本和构建号。

## 开始听

- **电脑**　点「添加文件夹」。文件夹里有多部作品时选「主资料库」，只有一部时选「单部作品」。
- **手机和平板**　开发版点「本地 → 本机文件 → 导入文件」，把音轨、封面和字幕一起选入。宽屏平板若已单独显示「本机」，直接从那里导入。0.3.2 需先在设置里打开「在底栏显示『本机』」。
- **ASMR.ONE**　点「浏览 ASMR.ONE」即可匿名播放。登录后可以管理自己的[播放列表](web/guide/articles/lists.md)。

点开作品，选择一条音轨开始播放。下次在同一台设备上打开「最近播放」，就能接着听。

## 查找作品与返回

在列表顶部下拉，看到「松开搜索」后松手，就能搜索当前资料库或播放列表。电脑也可按 `⌘ K` 或 `Ctrl K`。同名作品可通过「最近播放」上的来源、媒体类型和漫画版本来区分。

在触屏上用单指横滑，在触控板上用双指横滑。多图封面可以翻图，详情内容区可以切换分类。没有上一项时，右滑和点当前页的返回按钮一样。例如，从 ASMR.ONE 歌单右滑先回到列表目录，再右滑回到作品库。

## 播放与收藏

- **同步字幕**　原文和译文分行显示，可校准字幕时间、隐藏后续台词。电脑上点播放条的 CC 按钮可打开字幕浮窗。
- **分支剧情**　从「文件」点播时，队列只包含当前文件夹这一层的音轨和视频。关闭循环后，播完这一层就会停下，等你选择下一条分支。
- **定时暂停**　点播放页的月亮图标，设置倒计时或选择播完当前音轨后暂停。
- **收藏与离线**　点封面上的爱心，把作品加入本机的「我喜欢的」。在 Kikoeru 或 ASMR.ONE 作品详情点[缓存到本地](docs/getting-started.md#按需离线)，勾选要保存的文件。开发版在手机和平板上点「本地」即可查看已缓存的作品，宽屏平板也可单独显示「已缓存」。电脑点侧栏的「本地缓存」。

## 连接自己的 Kikoeru

在「设置 → Kikoeru」中点「添加」，填写服务首页地址，按需填写账号和密码，再点「保存并连接」。可直接输入 `nas.example.com/kikoeru` 或 `192.168.1.20:8888`，播放器会分别补上 `https://` 和 `http://`。

**Windows 电脑也能做服务器，无需 NAS 或 Docker。** 从 [Kikoeru Releases](https://github.com/Number178/kikoeru-express/releases) 下载 Windows x64 压缩包并完整解压。用 `点此运行kikoeru.bat` 启动时，同机填 `127.0.0.1:8889`。直接运行 `kikoeru-express.exe` 时，默认填 `127.0.0.1:8888`。首次使用请先在 Kikoeru 网页中设置访问权限并扫描作品。

[Windows 建库指南](https://0lvl0.github.io/Kuma-Player/wiki/kikoeru.html#windows) · [连接与线路设置](web/guide/articles/kikoeru.md) · [Kikoeru 服务端](https://number17.online/docs/kikoeru-server/) · [Docker 镜像说明](https://hub.docker.com/r/number17/kikoeru)

## 保存作品到 Kikoeru 音声库

**开发版**默认使用 Kikoeru 原生下载。启用并连接 Kikoeru 后，在 ASMR.ONE 作品详情点「下载 → 保存到资源库」。首次选择作品根目录，点「继续选择文件」，勾选音轨后点「保存所选内容」。等任务显示「已入库」，就能在对应的 Kikoeru 音声库按 RJ 编号搜索和播放。

- **Kikoeru 原生下载**　无需另装服务。开启用户验证时需以 `admin` 登录。如果中途退出播放器，Kikoeru 会继续下载。重新打开播放器后，可继续请求扫描和确认入库。
- **独立下载服务**　已有连接会继续使用。需要关闭播放器后仍能自动下载、重试和请求扫描时，可[单独部署下载服务](web/guide/articles/deploy.md)，在「设置 → 独立下载服务」添加地址和 API 令牌。

**已发布的 0.3.2** 使用独立下载服务，入口为「设置 → NAS 下载」。Kikoeru 原生下载和播放器内删除自建库作品仅在开发版提供。

[两种下载方式的设置与限制](docs/nas-download.md) · [文件选择与任务状态](web/guide/articles/nas.md) · [删除作品和重新保存](docs/nas-download.md#删除作品和重新保存)

## 音声漫画

**开发版**首次打开「音声漫画」时，按作品所在位置选择来源。之后可以在页面顶部切换。手机和平板启用后可从底栏的「漫画」进入。

- **本地音声漫画**　直接选择文件夹，无需搭建服务。播放器自动识别作品名、编号、封面和标签，合并同一作品的不同版本。
- **远程音声漫画**　填写已有服务的地址和访问密钥。

本地音声漫画默认按作品编号向 DLsite 查询资料，结果只在播放器内展示，原文件和文件夹名称保持不变。只用本地资料时，选文件夹前点右上角的齿轮，关闭「在线补全资料」。

使用**已发布的 0.3.2** 时，请在「设置 → 音声漫画」连接已有服务。也可下载[音声漫画服务包](https://github.com/0lvl0/Kuma-Player/releases/download/v0.3.2/Kuma-Voice-Comic-0.3.2.zip)，在电脑或 NAS 上启动。

[添加文件夹与管理作品](web/guide/articles/comics.md) · [电脑启动和 NAS 部署](https://0lvl0.github.io/Kuma-Player/wiki/comics.html#folder) · [从源码构建服务](docs/voice-comic-import.md) · [可选网页播放器](deploy/voice-comic-web/README.md)

## 从源码运行

Kuma Player 使用 Rust、Tauri 2 和 React 开发。安装 Rust 稳定版、Node.js 24 及对应平台的构建工具后，在项目根目录运行以下命令。

```sh
npm ci --ignore-scripts
npm run dev
```

[桌面端构建与测试](docs/tauri-desktop.md) · [移动端构建与测试](docs/tauri-mobile.md) · [构建使用文档](web/guide/README.md) · [更新服务与签名](deploy/player-updates/README.md)

## 许可证

[GNU Affero 通用公共许可证第 3 版（AGPL-3.0-only）](LICENSE)
