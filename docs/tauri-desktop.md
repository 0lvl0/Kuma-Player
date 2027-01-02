# Kuma Player 桌面版构建与开发说明

Kuma Player 桌面版使用 Tauri 2 和 React。应用标识为 `org.kumaplayer.next`。Mac 应用使用本地临时签名，未经 Apple 公证。Windows 安装程序未使用 Authenticode 签名。安装前请核对来源和校验值，具体步骤见[安装指南](../web/guide/articles/install.md)。

本文对应 0.3.3 Build 5。macOS 和 Windows 共用桌面构建号，详见[更新日志](../CHANGELOG.md)。

## 资料库与连接

文件或作品目录改名后，重扫会在同一来源内按文件系统身份核对，能唯一确认时沿用手工资料、收藏和续播。Windows 在可验证的本地 NTFS 卷上还会核对文件索引和大小，以识别改名后创建时间发生变化的音轨。首次升级的旧索引缺少身份记录，会抽样核对原有文件。无法确认来源时保留旧索引，先检查挂载点、盘符和权限，再重试。若实际是另一块磁盘，建议将它挂到其他位置后单独添加。移除旧索引会丢失手工编辑的资料。

每次启动都打开「最近播放」。还没有播放记录时，显示[快速开始](getting-started.md)。已有播放记录时，直接按最后播放时间展示作品。

「最近播放」的卡片标明音声、视频、音视频或漫画。作品列表已在顶部时，用鼠标或手指下拉至「松开搜索」再松手，可直接输入或替换当前页的搜索词。也可在顶部用触控板或滚轮再向上滚一次，或按 `⌘ K`（Mac）、`Ctrl K`（Windows）。从列表中段滚回顶部时，惯性滚动不会触发搜索。

启动时会加载已配置的 Kikoeru、ASMR.ONE 和已启用的音声漫画资料库。在设置中关闭 Kikoeru 后，「在线库」会隐藏 Kikoeru 标签，启动时跳过自建服务器的目录加载。已保存的连接在后台恢复，选线或重连完成后不会改变当前页面。

侧栏依次为「播放列表」「本地音声」「在线库」和已启用的「音声漫画」，底部是「设置」。各页都可点顶部标签或在列表上用触控板双指横滑切换。

- 「播放列表」默认打开「最近播放」，顶部可切到「我喜欢的」和「自建列表」。在「自建列表」目录点右上角的「新建列表」，也可右键单击已有列表，选择「重命名」或「删除列表」。
- 「本地音声」有本机作品时打开「本机文件」，没有时打开「已缓存」。首次在「本机文件」点「添加文件夹」，已有作品后在「来源」中点加号继续添加。
- 「在线库」首次打开默认显示 ASMR.ONE，之后恢复上次使用的来源。ASMR.ONE 顶部的「登录」「在线列表」「设置」分别用于登录、管理云端歌单和选择节点。
- 「音声漫画」切换来源时显示对应页面。首次选本地后点「添加文件夹」选择原目录，选远程后点「连接服务」填写地址和密钥。添加后，本地页右上角有「管理文件夹」，远程页有「切换入口」。允许扫描时，点「更新作品目录」可让服务器重新扫描漫画文件夹。

自建 Kikoeru、远程音声漫画和独立下载服务可为同一连接设置[备用线路](getting-started.md#在家直连出门自动切换)。自动模式优先尝试局域网。网络变化时清除探测缓存，未收到网络通知时会在上次失败 10 秒后的下一次请求重新探测。自动选线保留已有根目录、授权范围和缓存键。ASMR.ONE 仍使用独立的节点测速设置。

最近播放、本地文件夹、我喜欢的、自建列表、在线作品库和 ASMR.ONE 个人播放列表内的作品都支持连续滚动。在线作品库依据可见行以后的剩余作品数和滚动速度，提前补充可浏览内容。加载期间继续跟踪滚动，追加后立即复查剩余距离。本地列表分批显示已有索引，在线列表按需请求。默认每批 40 部，在“设置 → 资料库显示 → 每页作品数”可统一选择 12、20、40 或 60。

ASMR.ONE 和 Kikoeru 的关键词、标签、排序及字幕筛选交给相应服务查询。浏览作品库时会按服务端实际页长提前准备最多两批摘要，同时最多请求四页。按页码顺序接入列表，封面仍按需加载。上游每页数量可能与本地设置不同，播放器会保留多出的作品。追加一批需要多次请求时，每页返回后立即显示，重试时从失败的那一页继续。节点测速只请求一条作品，可能命中缓存。若作品请求超时，可保留条件重试。测速结果无法保证搜索、账号和媒体服务可用。

远程音声漫画沿服务端游标顺序预读。首批按设置读取，后续每次最多取 60 部，按设置分批显示。首次使用全库搜索、标签、版本筛选、名称或最近添加排序时，客户端会分批读取目录以建立检索索引，大库首次检索可能需要等待。建立索引时不读取播放历史或生成播放地址，显示或预读相应作品时才会处理。切换来源及重新扫描后重新获取目录。

点漫画封面打开详情，点「播放版本」下的任意一行直接播放。详情页可以「添加到 Kuma 播放列表」，点标签会返回漫画库筛选作品。从最近播放打开漫画仍会直接续播上次观看的版本。

| 平台 | 默认数据目录 |
| --- | --- |
| macOS | `~/Library/Application Support/org.kumaplayer.next/` |
| Windows | `%APPDATA%\org.kumaplayer.next\` |

原音视频、图片和外挂字幕仍在所选目录中，播放前需确保网络盘已挂载。变更 ASMR.ONE 播放列表、提交自建库下载任务和扫描远程漫画目录会影响实际连接的服务。

在作品详情页可展开长标题，点击封面下方的编号复制，或通过 DLsite 链接打开商品页。首次点「播放」从第一轨开始，听过的作品会显示续播按钮。想指定视频时，从「视频」页选片。在线作品的「刷新数据」位于右上角。

在 ASMR.ONE 详情页点「添加到播放列表」，可选「Kuma 播放列表」或「ASMR.ONE 在线列表」。Kuma 列表保存在本机，也可以直接新建。未播放过的在线作品只保存摘要，不会生成播放记录。点「下载」可选「缓存到本地」或「保存到资源库」。只有一个可用目标时，直接显示对应操作。

## 手势与播放

触屏用单指横滑。使用 Mac 触控板或 Windows 精确式触控板时，先把指针移到要操作的区域，再用两指横滑。优先操作起点所在的区域，没有上一项可切换时，右滑返回上一级。每次只做一个动作，滑回起点再松手可取消。

- 在多图封面、播放大图和全屏图上左右翻图。全屏时双击切换原图 1∶1 和初始大小，也可以双指捏合或按住 Ctrl 滚动鼠标滚轮。放大后拖动查看细节，复原后可左右翻图。触屏单指或触控板双指向上、向下滑动可关闭大图。
- 在作品内容区左滑看下一类，右滑回上一类。分类按页面显示顺序切换，保留各自的位置和已展开的文件夹。在第一类、单图封面、标题或简介处右滑返回原列表。
- 音声漫画详情和离线文件管理可以直接右滑返回原列表。在设置页空白处或服务入口右滑返回上一级。
- 在音频播放页的字幕区左滑查看队列，在队列上右滑回到字幕区。当前音轨没有字幕时，队列默认展开，收起后显示「暂未识别到字幕」。在字幕区或视频画面上右滑可收起播放页，播放继续。
- 在 ASMR.ONE 个人播放列表中，右滑先回列表目录，再右滑回作品库。横向缩略图条、输入框、滑杆和队列排序手柄保留原操作。

Mac 由 `src-tauri/src/gallery_swipe.rs` 转发原生触控板事件，在 `src/renderer/hooks/reelGesture.ts` 中按起点分发。Windows 通过 `src/renderer/hooks/workspaceWheel.ts` 处理 WebView2 的像素级横向滚动，通过 `src-tauri/src/windows_touchpad.rs` 识别精确式触控板的双指纵向滑动以关闭全屏图片。桌面和移动端共用的返回逻辑见 `src/renderer/mobile/useMobileBack.ts`。

音频播放页顶部显示作品名，长标题会往返滚动。封面下显示当前音轨名，右栏可切换字幕和队列。左右切图支持方向键、横向滚动、拖动和缩略图选择。开启系统的减少动态效果后，标题可手动横向滚动，切图会直接切换。

桌面端与移动端共用 Rust 的随机播放规则。当前音轨保留在首位，其他音轨按作品区分。对于同一作品中带 WAV、MP3、FLAC、M4A 或 OGG 格式标记的同名版本，优先选择与当前音轨相同的格式。跨作品的同名音轨分别保留。桌面端的音视频仍由系统 WebView 播放。

从「文件」点播时，队列只包含当前文件夹的音轨和视频。「播完本轨暂停」会暂停下一轨预读，保留原有循环模式。在线点播准备期间可再次点击取消，或改选音轨。切换字幕失败时保留原字幕，可在详情页查看原因并重试。

## 构建

开发环境使用 Node.js 24、npm、Rust 稳定版和对应平台的构建工具。macOS 需要 Xcode 命令行工具，Windows 需要 Visual Studio C++ 构建工具和 WebView2。独立构建的应用使用系统 WebView，运行时无需 Node 或外部 FFmpeg。

在本机非同步目录的工作副本中执行下列命令。打包脚本按项目下的 `target/` 核对桌面成品。将 `CARGO_TARGET_DIR` 指向其他位置时，脚本会跳过成品检查及自动清理。

```sh
npm ci --ignore-scripts
npm run dev
```

| 命令 | 作用 |
| --- | --- |
| `npm run build` | 构建原生程序 |
| `npm run package:mac` | 构建本机架构的 Mac 应用包 |
| `npm run package:tauri:mac -- --target universal-apple-darwin` | 同时构建 Apple 芯片和 Intel 版本，需先安装两个 Darwin Rust 目标 |
| `npm run package:win` | 在 Windows 生成当前用户 NSIS 安装包 |
| `npm run build:tauri-ui` | 类型检查并生成主窗口和字幕窗口的静态资源 |
| `npm test` | 运行界面、共享模块及服务回归测试 |
| `npm run test:rust` | 运行共享核心与宿主的单元和集成测试 |
| `npm run e2e` | 单独运行 Rust 资料库的只读扫描和路径边界测试 |
| `npm run test:tauri` | 用独立临时资料库启动桌面窗口，完成播放、字幕、窗口和队列检查后退出 |

资料库的扫描、索引清理、收藏和续播测试都在 `crates/kuma-core` 中。只读扫描默认使用 `tests/fixtures/library`，使用临时数据库，关闭在线元数据查询。可用 `READ_ONLY_LIBRARY_PATH` 指定其他目录，相对路径从项目根目录解析。要抽查子目录，可将 `READ_ONLY_LIBRARY_SAMPLE_PATHS` 设为以逗号分隔的相对路径。测试会比较扫描前后的目录结构、文件大小和修改时间，请选用测试期间不会被其他程序修改的目录。

单独执行 Cargo 的宿主命令前，先运行 `npm run build:tauri-ui`。原生窗口测试需要桌面会话和本机回环访问。测试资源、临时目录授权与测试控制命令仅在 `smoke` 特性中启用。生产包不要使用这个特性。Windows 版本会额外检查标题栏、最大化恢复和托盘注册，Mac 版本检查 MKV 播放和跳转。

macOS 上如果把 Cargo 输出移到临时目录，先创建目录，再用 `realpath` 取得实际路径并赋给 `CARGO_TARGET_DIR`。通过 `/var` 这类符号链接启动测试程序时，Tauri 更新器可能拒绝解析可执行文件路径。

### Mac 和 Windows 共用桌面 Build 号

Tauri 桌面版从 [tauri.conf.json](../src-tauri/tauri.conf.json) 的 `bundle.macOS.bundleVersion` 读取 Build 号。这个字段直接写入 Mac 应用的 `CFBundleVersion`，Windows 和 Mac 的设置页也读取同一个值。开发、直接运行 Cargo、本地打包和 GitHub Actions 都使用当前提交里的编号。重复打包不会递增。

同一版本发布下一批桌面包时，递增 `bundleVersion`。更新版本号时，在同一次提交中将它重置为 `"1"`。编号必须是无前导零的十进制正整数字符串。Mac 和 Windows 从同一提交打包。

iOS 和 Android 沿用各自的[移动端编号规则](tauri-mobile.md)。

### 软件更新

「设置 → 软件更新」可选正式版或测试版、验证并保存测试版访问码、关闭自动检查或手动检查。先比较版本，再比较同版本的 Build。离线时保留上次查到的说明，安装前需要联网核对。

Mac 和 Windows 可以「仅下载」或「更新并重启」。已验签的安装包最多缓存 7 天，再次打开应用后会重新核对清单和包签名。用户确认安装后先保存播放位置，保存失败会取消安装。也可选择「手动下载」。各平台、渠道的清单和签名流程见[更新服务说明](../deploy/player-updates/README.md)。本地构建不会自动发布更新。

### 打包后的自动清理

Tauri 的 Mac、Windows、iOS 和 Android 打包脚本在安装包通过检查后清理构建缓存。Mac 核对应用标识、版本、Build 号和代码签名，生成 DMG 时另验映像。Windows 对 NSIS 安装程序核对文件名与可执行文件头。移动端的检查见[移动端构建说明](tauri-mobile.md)。这些检查不代替公证或真机安装验收。

清理范围包括当前项目的 Cargo 编译中间文件、iOS 模拟器和专项测试构建缓存、Gradle 中间文件及 Vite 缓存。保留 `release/`、桌面应用包、iOS 真机静态库、Android 安装包与 JNI 库、构建计数、项目依赖、签名资料和预览文件。不会扫描系统临时目录或其他项目进行删除。

打包或检查失败、未产生新包、发现构建目录在用时会保留缓存。可用 `node tools/clean-build-cache.mjs --dry-run` 查看候选路径。清理后下次编译需要重新生成缓存，耗时可能增加。

## 架构

| 模块 | 职责 |
| --- | --- |
| `crates/kuma-core` | SQLite、扫描、搜索、收藏、播放状态、字幕、在线服务、鉴权和媒体缓存。可单独编译，不依赖 Tauri |
| `src-tauri` | 宿主窗口、原生选择器、系统安全存储、字幕浮窗和 Windows 托盘 |
| `src/renderer/tauri` | 连接已有调用和事件接口，管理订阅取消和浮窗首次同步 |
| `src/renderer`、`src/subtitle-renderer` | 保留的界面、主题、播放状态、队列、快捷操作 |
| `src/main` | 共享的通信协议、扫描类型、字幕工具及 Node.js 测试模块 |
| `server`、`nas-downloader` | 独立部署的现有服务，不随桌面版切换 |

### 媒体与性能

- 拖动进度条时先预览时间和字幕，松开后执行一次精确定位，切走窗口则取消拖动。停止视频或切换到音频后释放旧视频源，收起播放详情时继续使用原有视频元素。
- 首屏只返回作品摘要。打开或播放作品时查询音轨和字幕。扫描保留首条即时更新，其余分批送达。未变更的媒体清单可跳过重写。
- 本地播放地址使用作品编号和路径摘要。读取时查询当前索引，核对文件的实际路径。重扫后音轨顺序变化不会改变原文件的播放地址。网关用固定大小的表提示查询位置，浏览过的本地作品不会逐一留在地址表中。
- macOS 多个来源同时检测网络卷时共享探测结果。手动重连超时后可以修改 SMB 地址。扫描期间已移走的顶层作品目录会跳过，根目录断开或作品内部读取失败时保留旧索引。
- 网格优先请求首批封面。较大的本地 JPEG 按需缩小解码，预览内存缓存上限为 16 MiB。详情和图库始终请求原图。
- 播放通过随机路径的回环网关。读取时校验本地路径或当前账号，播放缓存默认 5 GiB，按 2 MiB 分块。并发读者可以共享同一次下载，已收到的字节可立即播放。完整性校验通过后才写入缓存。磁盘缓存不可用时仍可打开本地库。
- 缓存占用随分块的写入和淘汰同步更新。Kikoeru 和 ASMR.ONE 的媒体、图片和字幕请求遇到原站拒绝认证时，如已保存密码且本次尚未续签，会续签并重试一次。重定向目标不会收到登录凭据。
- macOS 支持直接播放兼容 WebM 的 Matroska 内容。对符合条件的 H.264、HEVC 视频及 AAC-LC、双声道或单声道 Opus 和 MP3 组合，按需换封装到临时 MP4。保留主要音视频轨的编码数据。大文件首次准备需要时间与临时空间，远程 MKV 可能需要先下载。未实现通用转码、内嵌字幕提取和多音轨切换。
- 外挂字幕支持 SRT、VTT、LRC、ASS，优先识别 Unicode，非 UTF-8 字幕尝试旧式编码检测。短文本或多种编码混合时可能误判。

## 桌面与移动端的播放边界

macOS 和 Windows 桌面均使用系统 WebView 的音视频元素，分别由 WebKit 和 WebView2 播放。播放器通过网页媒体会话接收系统支持的媒体命令。桌面字幕浮窗、图库手势、托盘等系统集成独立于音频解码。

iOS 和 Android 共用 Rust 播放队列，分别由 AVPlayer 和 ExoPlayer 输出。移动端的命令顺序、解码回调、队列溢出和过期事件测试已纳入常规 `cargo test --workspace --locked`。单独执行 `cargo test --locked -p kuma-tauri --lib native_audio::` 可验证这些逻辑，无需启动播放器或模拟器。`npm run test:tauri` 会打开真实桌面窗口，仅在适合进行界面验收时运行。

## Windows 原生输出测试

执行 `cargo test --locked -p kuma-tauri --features smoke --test windows-audio` 可用临时资料库和四秒静音 WAV 验证 Rust 播放指令、定位单位换算、过期指令拒绝、回环授权、停播后的资源回收和播放队列回读。仅在 Windows 上，测试还会用 WinRT MediaPlayer 执行加载、播放、暂停、定位、音量调整和停止，并把实测时钟回传给 Rust。测试关闭媒体键接管，限于本机这一条测试音轨。

该适配器只编入上述测试目标。Windows 正常构建继续通过 WebView2 播放。跨平台的指令测试和交叉编译无法验证 Windows 解码、系统媒体控制或音频设备，仍需在有音频设备的 Windows 环境执行测试。

## 回归测试

```sh
npm run build:tauri-ui
cargo fmt --all -- --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
npm test
node --test tests/desktop-build.test.mjs tests/mobile-build.test.mjs tests/package-cleanup.test.mjs tests/voice-comic-import.test.mjs
npm run test:voice-comic-web
```

Mac 上可用临时密钥和本地测试服务检查更新清单、签名及上传流程。以下命令不会发布版本。

```sh
node --test tests/desktop-update-release.test.mjs
python3 -B -m unittest discover -s tests -p test_publish_player_updates.py
```

安装 Playwright Chromium 后，可单独运行搜索、图片、队列、导航和字幕回归测试。使用已有浏览器时可通过 `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` 指定可执行文件。`tests/mobile/` 下列出的脚本也包含桌面场景。

```sh
node tests/desktop/catalog-scroll.mjs
node tests/desktop/image-refresh.mjs
node tests/desktop/image-zoom.mjs
node tests/desktop/work-images.mjs
node tests/desktop/queue-refresh.mjs
node tests/desktop/trackpad-player.mjs
node tests/mobile/catalog-search.mjs
node tests/mobile/library-switcher.mjs
node tests/mobile/comic-back.mjs
node tests/mobile/detail-swipes.mjs
node tests/mobile/playlist-back.mjs
node tests/desktop/subtitle-follow.mjs
```

这些脚本模拟输入和服务响应。原生窗口测试另行运行 `npm run test:tauri`。验收手势时还需在 Mac 和 Windows 上用实际触控板检查指针位置、横滑方向、惯性和捏合，并在触屏上检查单指横滑与纵向滚动能否正确区分。

匿名、只读的 ASMR.ONE 公开接口测试可以单独执行。

```sh
cargo test -p kuma-core --lib anonymous_public_asmr_smoke -- --ignored --nocapture
```

手机和平板的构建、播放和测试方法见[移动端开发说明](tauri-mobile.md)。
