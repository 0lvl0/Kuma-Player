# Kuma Player

Kuma Player 是一款跨平台音声播放器，支持 macOS、Windows、iOS、iPadOS 和 Android。你可以播放本地文件、连接自建的 Kikoeru 音声库或直接浏览 ASMR.ONE，也可以观看本地或远程音声漫画。

[使用文档](https://0lvl0.github.io/Kuma-Player/) · [安装与个人签名](web/guide/articles/install.md) · [快速开始](docs/getting-started.md) · [播放与字幕](web/guide/articles/playback.md) · [更新日志](CHANGELOG.md) · [常见问题](web/guide/articles/faq.md) · [反馈与建议](https://github.com/0lvl0/Kuma-Player/issues/new/choose)

## [下载 Kuma Player 0.3.3](https://github.com/0lvl0/Kuma-Player/releases/tag/v0.3.3)

| 设备 | 下载安装包 | 安装要求 |
| --- | --- | --- |
| macOS | [通用 DMG · Build 5](https://github.com/0lvl0/Kuma-Player/releases/download/v0.3.3/KumaPlayer-0.3.3-5-Tauri-macOS-universal.dmg) | macOS 12 及以上，支持 Apple 芯片和 Intel。应用带本地临时签名，未经 Apple 公证 |
| Windows | [x64 EXE · Build 5](https://github.com/0lvl0/Kuma-Player/releases/download/v0.3.3/KumaPlayer-0.3.3-5-Tauri-Windows-x64-setup.exe) | 需要 WebView2。安装程序未使用 Authenticode 签名 |
| iPhone 和 iPad | [未签名 IPA · Build 5](https://github.com/0lvl0/Kuma-Player/releases/download/v0.3.3/KumaPlayer-0.3.3-5-Tauri-unsigned.ipa) | iOS 或 iPadOS 16 及以上，需要用自己的 Apple 账户签名后侧载 |
| Android | [ARM64 APK · Build 6](https://github.com/0lvl0/Kuma-Player/releases/download/v0.3.3/KumaPlayer-0.3.3-6-Tauri-Android-arm64-release.apk) | Android 7.0 及以上，WebView 105 及以上。使用发行证书签名，系统升级码为 32 |

安装前请按[安装指南](web/guide/articles/install.md)核对 [SHA-256 校验值](https://github.com/0lvl0/Kuma-Player/releases/download/v0.3.3/SHA256SUMS)。Windows 与 macOS 共用桌面构建号（Build），iOS 与 Android 各自计数。判断更新时，先比较版本号，再比较同一平台的 Build。

已安装的用户可在「设置 → 软件更新」点「检查更新」。电脑可点「更新并重启」，Android 点「下载并安装」后在系统中确认。iPhone 和 iPad 从本版起也会在应用内提醒更新，仍需自行签名安装。旧版若只有 GitHub Releases 链接，直接下载上方 IPA，沿用原 Apple 账户和应用标识覆盖安装。

## 开始听

- **电脑**　首次点「本地音声 → 本机文件 → 添加文件夹」。有多部作品时选「主资料库」，只有一部时选「单部作品」。以后在「本机文件」点「来源」中的加号继续添加。
- **手机和平板**　点「本地 → 本机文件 → 导入」，可以按文件夹导入一部作品，也可以多选文件并填写作品名。
- **ASMR.ONE**　打开「在线库 → ASMR.ONE」即可匿名播放。点「登录」后，在「在线列表」管理自己的[云端歌单](web/guide/articles/lists.md)。

点开作品，选择一条音轨开始播放。下次在同一台设备上打开「播放列表 → 最近播放」，就能接着听。

## 查找作品与返回

在列表顶部下拉，看到「松开搜索」后松手，就能搜索当前资料库或播放列表。电脑也可按 `⌘ K` 或 `Ctrl K`。同名作品可通过「最近播放」上的来源、媒体类型和漫画版本来区分。

在触屏上用单指横滑，在触控板上用双指横滑。多图封面可以翻图，详情内容区可以切换分类。没有上一项时，右滑和点当前页的返回按钮一样。例如，从 ASMR.ONE 歌单右滑先回到列表目录，再右滑回到作品库。

## 播放与收藏

- **同步字幕**　原文和译文分行显示，可校准字幕时间、隐藏后续台词。电脑上点播放条的 CC 按钮可打开字幕浮窗。
- **分支剧情**　从「文件」点播时，队列只包含当前文件夹这一层的音轨和视频。关闭循环后，播完这一层就会停下，等你选择下一条分支。
- **定时暂停**　点播放页的月亮图标，设置倒计时或选择播完当前音轨后暂停。
- **收藏与离线**　点封面上的爱心，在「播放列表 → 我喜欢的」查看收藏。在 Kikoeru 或 ASMR.ONE 作品详情选择[缓存到本地](docs/getting-started.md#按需离线)，有「下载」菜单时先点开。电脑在「本地音声 → 已缓存」查看，手机和平板在「本地 → 已缓存」查看。

## 连接自己的 Kikoeru

打开「设置 → Kikoeru」并启用入口。已有其他连接时先点「添加」。填写服务首页地址，按需填写账号和密码，点「保存并连接」。连接后，从「在线库 → Kikoeru」浏览作品。地址可直接输入 `nas.example.com/kikoeru` 或 `192.168.1.20:8888`，播放器会分别补上 `https://` 和 `http://`。

**Windows 电脑也能做服务器，无需 NAS 或 Docker。** 从 [Kikoeru Releases](https://github.com/Number178/kikoeru-express/releases) 下载 Windows x64 压缩包并完整解压。用 `点此运行kikoeru.bat` 启动时，同机填 `127.0.0.1:8889`。直接运行 `kikoeru-express.exe` 时，默认填 `127.0.0.1:8888`。首次使用请先在 Kikoeru 网页中设置访问权限并扫描作品。

[Windows 建库指南](https://0lvl0.github.io/Kuma-Player/wiki/kikoeru.html#windows) · [连接与线路设置](web/guide/articles/kikoeru.md) · [Kikoeru 服务端](https://number17.online/docs/kikoeru-server/) · [Docker 镜像说明](https://hub.docker.com/r/number17/kikoeru)

## 保存作品到 Kikoeru 音声库

默认使用 Kikoeru 原生下载。连接支持文件同步的 Kikoeru 后，在 ASMR.ONE 作品详情点「下载 → 保存到资源库」。只有自建库可选时，直接点「保存到自建库」。首次选择作品根目录，点「继续选择文件」，勾选音轨后点「保存所选内容」。等任务显示「已入库」，就能在对应的 Kikoeru 音声库按 RJ 编号搜索和播放。

- **Kikoeru 原生下载**　无需另装服务。开启用户验证时需以 `admin` 登录。等 Kikoeru 确认接收任务后，即可退出播放器，服务器会继续下载。重新打开播放器后，可继续请求扫描和确认入库。
- **独立下载服务**　已有连接会继续使用。需要关闭播放器后仍能自动下载、重试和请求扫描时，可[单独部署下载服务](web/guide/articles/deploy.md)，在「设置 → 独立下载服务」添加地址和 API 令牌。

想从独立服务切回原生下载时，在「设置 → 独立下载服务」点「恢复原生下载」。原地址和令牌会保留。

[两种下载方式的设置与限制](docs/nas-download.md) · [文件选择与任务状态](web/guide/articles/nas.md) · [删除作品和重新保存](docs/nas-download.md#删除作品和重新保存)

## 音声漫画

首次可从「设置 → 音声漫画 → 选择来源」进入。启用后，电脑侧栏和手机、平板底栏会显示「音声漫画」。点顶部标签或横滑就能切换本地和远程页面，先看说明，再决定要添加哪种来源。

- **本地音声漫画**　点「添加文件夹」，选择单部作品的文件夹或多部作品的上级文件夹。电脑直接读取原目录，手机和平板会将视频复制到本机。
- **远程音声漫画**　点「连接服务」，填写地址和访问密钥。在电脑或 NAS 上自建漫画库可下载[音声漫画服务包 0.3.3](https://github.com/0lvl0/Kuma-Player/releases/download/v0.3.3/Kuma-Voice-Comic-0.3.3.zip)。

本地音声漫画默认按作品编号向 DLsite 查询资料，结果只在播放器内展示，原文件和文件夹名称保持不变。只用本地资料时，在「本地音声漫画」页关闭「在线补全资料」再添加文件夹。

已有远程连接时，点「切换入口」可切换已保存的地址或添加新地址。服务器新增作品后，在支持扫描的线路上点「更新作品目录」。电脑上这两个按钮在右上角，手机和平板上在「来源设置」里。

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
