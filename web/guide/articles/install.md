# 安装与更新

下载 Kuma Player 0.3.3，核对文件后安装。iPhone 和 iPad 需要用自己的 Apple 账户签名。

## 选择安装包 {#download}

下面的文件来自 [Kuma Player 0.3.3 正式版](https://github.com/0lvl0/Kuma-Player/releases/tag/v0.3.3)。点设备名称看安装步骤，点文件类型直接下载。

| 设备 | 下载 | 系统与签名 |
| --- | --- | --- |
| [macOS](#mac) | [DMG Build 5](https://github.com/0lvl0/Kuma-Player/releases/download/v0.3.3/KumaPlayer-0.3.3-5-Tauri-macOS-universal.dmg) | macOS 12 及以上，支持 Apple 芯片和 Intel。应用带本地临时签名，未经 Apple 公证 |
| [Windows](#windows) | [EXE Build 5](https://github.com/0lvl0/Kuma-Player/releases/download/v0.3.3/KumaPlayer-0.3.3-5-Tauri-Windows-x64-setup.exe) | x64，需要 WebView2。安装程序未签名 |
| [iPhone 和 iPad](#ios) | [IPA Build 5](https://github.com/0lvl0/Kuma-Player/releases/download/v0.3.3/KumaPlayer-0.3.3-5-Tauri-unsigned.ipa) | iOS 或 iPadOS 16 及以上。需个人签名后侧载 |
| [Android](#android) | [APK Build 6](https://github.com/0lvl0/Kuma-Player/releases/download/v0.3.3/KumaPlayer-0.3.3-6-Tauri-Android-arm64-release.apk) | Android 7.0 及以上，ARM64，WebView 105 及以上。已用发行证书签名 |

在发布页手动下载时请展开 **Assets**。**Source code** 是项目源码。要自建远程漫画库，请另行下载[音声漫画服务包](comics.md#folder)。

### 核对安装包 {#checksum}

下载同一发布页的 [SHA256SUMS](https://github.com/0lvl0/Kuma-Player/releases/download/v0.3.3/SHA256SUMS)，用文本编辑器打开，按**完整文件名**找到对应行。把以下命令中的文件名换成实际文件名，在下载目录运行，确认输出的 SHA-256 与该行一致。

- macOS 终端执行 `shasum -a 256 "安装包.dmg"`。
- Windows PowerShell 执行 `Get-FileHash -Algorithm SHA256 "安装包.exe"`。
- IPA 请在签名前核对。APK 和音声漫画服务包也可以用同样的方法检查。

> 来源不明、校验不符或系统提示文件损坏、含有恶意软件时，请停止安装。也可以[请 Agent 协助检查和安装](#agent)。

## 软件更新 {#software-updates}

在「设置 → 软件更新」查看当前版本和构建号（Build）。点「检查更新」可立即查询。默认检查正式版，首次检查测试版需验证访问码。

播放器先比较版本号。版本相同时，只提示当前平台 Build 更高的更新。各平台分别打包，Build 可以不同，例如本次 Android 是 Build 6，其他平台是 Build 5。

「自动检查更新」默认开启，关闭后仍可手动检查。断网时会保留上次查到的更新说明。检查时只请求对应系统和渠道的版本清单，不上传播放记录。

- **iPhone 和 iPad**　首次打开或距上次成功检查已满一小时，播放器会在启动 15 秒后检查。在前台时每小时检查一次。回到前台或恢复联网时，若已到检查时间，会补查一次。自动检查发现新版后，设置入口会显示红点，点应用内提醒的「查看更新」可阅读说明。应用不会发送后台推送。
- **Windows、Mac 和 Android**　检查成功后，24 小时内不会重复自动检查。

![iPhone 上的「软件更新」可以手动检查、切换渠道或调整自动检查设置](../assets/updates-ios.webp)

### 下载和安装更新 {#install-update}

| 想做什么 | 操作 |
| --- | --- |
| iPhone 或 iPad 更新 | 点「前往下载页」获取 IPA，也可直接打开 [GitHub Releases](https://github.com/0lvl0/Kuma-Player/releases)。下载后用自己的 Apple 账户[自签名并侧载安装](#ios)，覆盖更新时沿用原账户和应用标识 |
| Windows 或 Mac 立即更新 | 点「更新并重启」。播放器会在安装前暂停并保存进度，系统可能要求确认 |
| 电脑上继续听，稍后安装 | 点「仅下载」。更新包验证通过后，方便时再点「重启并安装」 |
| 电脑重开应用后使用已下载的包 | 点「核对并重启安装」。播放器会联网核对版本，并验证本机更新包的签名 |
| Android 更新 | 点「下载并安装」。APK 校验通过后，在系统安装器中确认更新。若系统要求授权，允许 Kuma Player 安装应用后返回，点「继续安装」 |
| 手动安装 | 电脑和 Android 可点「手动下载」打开下载页。Android 新旧包需使用同一签名 |

电脑上已验证的更新包最多保留 7 天。缓存被清理、过期或版本改变时，需重新确认下载。若只能在本次运行中使用，设置页会提示。

首次切换到「测试版」时，输入访问码后点「验证并保存」或按回车。出现「测试版访问码已保存到本机」后，同一台设备会自动沿用。点空白处不会提交。换码时点「更换访问码」，新码验证成功后才替换原码。浏览器单独要求登录时，用户名为 `kuma`，密码为测试版访问码。切回正式版不会自动降级。

重启安装前，先等离线下载、导入和扫描完成。若校验失败，请停止安装并核对文件来源。

## macOS {#mac}

DMG 内的应用已有临时签名，通常无需重新签名或登录 Apple 账户。临时签名无法证明发布者身份。

1. 双击打开 DMG。把 Kuma Player 拖到「应用程序」文件夹，推出磁盘映像。遇到同名应用先看[更新前的检查](#upgrade)。
2. 从「应用程序」打开 Kuma Player。若只提示无法验证开发者或未公证，确认来源可信且文件完整后，可在「系统设置 → 隐私与安全性」中找到 Kuma Player，点「仍要打开」。较早系统可在「系统偏好设置 → 安全性与隐私 → 通用」中查看。详见 [Apple 的 Mac App 安全说明](https://support.apple.com/zh-cn/102445)。
3. 点「添加文件夹」，选择一个你能读取的音声目录。使用 NAS 时，如果系统询问是否允许访问本地网络，按需要授权。

### 给自己构建的 Mac 应用签名 {#mac-sign}

仅当你从可信源码构建了**未签名**的应用时使用。退出应用，在终端进入存放 `Kuma Player.app` 的可写目录，对副本执行以下命令。第一条添加本地临时签名，第二条检查签名。已签名的应用可跳过这一步。

```sh
codesign --sign - --options runtime --timestamp=none "Kuma Player.app" &&
codesign --verify --strict --all-architectures --verbose=2 "Kuma Player.app"
```

签名检查通过后，macOS 仍可能提示未公证。遇到检查失败时保留原文件，重新核实构建来源。无需关闭系统安全防护。

## Windows {#windows}

1. 在「设置 → 系统 → 系统信息」查看系统类型，核对安装包适用的处理器架构。
2. 双击安装程序，按向导为当前用户安装。若系统提示风险或来源不明，请先核实发布者。
3. 从开始菜单启动 Kuma Player，确认能打开「最近播放」。点「添加文件夹」试播本地文件。

如果系统提示缺少 WebView2，安装 [Microsoft 提供的 WebView2 常青运行时](https://developer.microsoft.com/zh-cn/microsoft-edge/webview2/)，再重新启动播放器。

## iPhone 和 iPad {#ios}

iPhone 和 iPad 共用一个未签名 IPA。用电脑上的 [Sideloadly](https://sideloadly.io/) 给自己的设备签名安装，无需自行编译。

**覆盖更新前**，保留设备上的应用，核对上次使用的 Apple 账户和应用标识（Bundle ID）。沿用这两项再安装，避免生成另一个应用。

1. 在电脑上从工具官网核对系统要求并安装工具。连接并解锁自己的设备，核对信任提示中的电脑。
2. 把 IPA 拖入工具，选对目标设备，填写自己的 Apple 账户，点「Start」。确认接受第三方工具的登录方式后，亲自完成登录和双重认证。不要把密码或验证码发给他人或 Agent。
3. 若系统要求启用开发者模式，请先阅读 [Apple 的风险与启用说明](https://developer.apple.com/documentation/xcode/enabling-developer-mode-on-a-device)。接受风险后，在「设置 → 隐私与安全性 → 开发者模式」按提示重启并确认。设备需要先完成相关配对才可能出现这个选项。
4. 如果系统提示开发者不受信任，在「设置 → 通用 → VPN 与设备管理」核对是否为自己的签名身份。仅确认自己的身份后再打开应用。
5. 打开「设置 → 软件更新」核对版本和 Build。需要导入文件时，点「本地 → 本机文件 → [导入](local.md#mobile)」。接入自建服务时按需允许访问本地网络。

免费账号通过 Sideloadly 签名通常有效 7 天。提前检查工具的自动续签状态，过期时优先用同一账号和应用标识重新签名安装，保留原应用。详情见 [Sideloadly 常见问题](https://sideloadly.io/faq.html)。

## 请 Agent 帮忙安装 {#agent}

把下面的模板复制给能在你电脑上操作的 Agent，填入设备和文件位置。知道校验值时一并填入。账号登录、信任设备和系统授权由你本人操作。

```plaintext
请帮我在【Mac / iPhone / iPad】安装 Kuma Player。
安装包位于【本机路径】，可信来源提供的 SHA-256 为【校验值或未提供】。
先检查文件来源、版本、架构和签名状态。有校验值时请比对。
遇到来源不明、校验失败、损坏或恶意软件提示，立即停止。
Mac 应用已有临时签名时不要强制重签。
如果是我自行构建的未签名 Mac 应用，只给副本添加本地临时签名并验证。
iPhone 或 iPad 请协助我用 Sideloadly 选对设备和 IPA，提示我亲自登录和授权。
不要读取或保存我的密码、验证码和私钥。不要关闭系统防护。
如需覆盖同名应用，请先停下让我确认。不要卸载应用或删除数据。
完成后告诉我装到了哪台设备、版本号和 Build，以及还需我做什么。
```

## Android {#android}

请使用 ARM64 版 APK。此版本的 Android 系统升级码 `versionCode` 为 32，与播放器显示的 Build 分开计数。

1. 核对设备是否支持该包的 ARM64 架构。将 APK 传到设备，在文件管理器中打开。
2. 如果系统要求允许该来源安装应用，先核实来源和签名。只对本次使用的文件管理器按需授权，安装后可以关闭该授权。不同厂商菜单名称有差异，参阅 [Android 安装说明](https://support.google.com/android/answer/9457058?hl=zh-Hans)。
3. 启动应用并试播一条音轨。使用系统媒体控件或访问局域网时，根据设备实际提示授权。

看到「当前 WebView 版本过低」时，点「关闭应用」，在应用商店更新 Android System WebView 或升级手机系统，再重新打开播放器。需要 WebView 105 或更高版本。

遇到签名冲突或版本过低，请保留原应用，确认新包和原包的签名一致且 `versionCode` 更高。

## 更新前的检查 {#upgrade}

在「设置 → 软件更新」核对当前版本和 Build。更新前备份导入文件的原件，记录常用服务地址。遇到签名冲突时请保留原应用，卸载可能会删除本机导入的文件和离线下载。
