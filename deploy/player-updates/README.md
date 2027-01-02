# Kuma Player 更新服务

**只提交源码时，无需运行签名或上传命令。** 推送到 GitHub、生成本地安装包或给设备安装，都不会改动更新站点的清单。向测试渠道上传也会让有访问权限的用户收到更新，需要单独确认。

Windows、macOS、Android 和 iOS / iPadOS 从 `https://kikoclaw.cloud/kuma/updates/v1/` 获取更新。各平台使用独立清单，正式版放在 `stable/`，测试版放在 `beta/`。正式版默认匿名可读，测试版清单、页面和安装包都需要 HTTPS Basic 认证。未发布的平台无需创建空清单。请求缺失的清单时，正式渠道和已通过认证的测试渠道返回 HTTP 204。只有经授权的发布者可以通过 SSH 写入。

## 客户端行为

- 自动检查默认开启。启动时先加载资料库，15 秒后若已到检查时间，查询当前系统和渠道的版本。检查成功后，iPhone 和 iPad 在前台每小时检查一次，Windows、macOS 和 Android 仍间隔 24 小时。短暂失败采用退避重试，恢复联网及回到前台时会核对是否到期。用户可以随时手动接管检查、关闭自动检查或改选渠道。上次结果按平台、当前版本、Build 和渠道区分，只用于显示，不能直接授权下载或安装。
- 先比较主版本、次版本和补丁号，再比较数字 Build。新版本可以从 Build 1 开始。macOS 与 Windows 共用桌面 Build，iOS / iPadOS 和 Android 分别计数，发布时逐个平台核对安装包内的真实值。切换渠道不会自动降级。正式版和测试版必须使用不同的发布目录及签名清单。
- 桌面端「仅下载」在应用缓存目录按平台、架构和渠道分别保留一份已验签包，每份最多 256 MiB，最长 7 天。跨进程复用前先重新获取已签名清单，核对版本、Build 和包签名。失效时提示重新下载，无法写缓存时说明仅本次运行可用。只有用户明确选择重启安装后，才允许保存播放位置并启动安装。验证或保存失败时保留当前应用。安装期间应避免正在进行的离线下载、扫描和其他写入。
- Mac 使用通用 `.app.tar.gz`，手动安装保留 DMG。Windows x64 使用当前用户的 NSIS 安装程序。系统可能拦截未公证或未做平台签名的应用，遇到问题请按[安装指南](../../web/guide/articles/install.md)核对来源。
- Android 按签名清单 `files` 中的标准文件名下载 APK 到应用私有缓存，下载完成和每次打开安装器前核对 SHA-256。包名和签名必须与已安装应用一致，版本名必须匹配清单，`versionCode` 必须递增。最终由用户在系统安装器里确认。
- iPhone 和 iPad 共用 `ios` 签名清单，用户可在「设置 → 软件更新」点「检查更新」。自动检查发现新版后显示红点和应用内提醒，无后台推送。用户点「查看更新 → 前往下载页」获取未签名 IPA，沿用原 Apple 账户和应用标识签名后侧载安装。仍保留 [GitHub Releases](https://github.com/0lvl0/Kuma-Player/releases) 入口。仅提供该入口的旧版客户端不会请求清单。
- 测试版首次检查时输入访问码，成功后复用播放器加密凭据存储。浏览器独立认证，用户名为 `kuma`，密码为测试版访问码。更换访问码后，在更新设置中展开访问码重新填写。

## 签名与部署边界

应用通过 [tauri.conf.json](../../src-tauri/tauri.conf.json) 的 `plugins.updater.pubkey` 校验所有平台的签名清单，桌面下载后还要校验安装包及其签名版本。签名覆盖完整清单，含平台、渠道、版本、Build、说明和文件摘要。桌面清单还包含更新包地址及包签名。下载页地址由应用根据已校验的字段构造，客户端请求清单或更新包时拒绝重定向。

发布私钥默认存放在发布机的 `~/.tauri/kuma-player-updater.key`，也可通过 `TAURI_SIGNING_PRIVATE_KEY_PATH` 指定。加密私钥另用 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`。以仅当前用户可读的权限保存，另做安全离线备份。不要把私钥、访问码和 SSH 密钥放入代码、下载目录、日志或安装包。轮换公钥前需要先用旧密钥发布过渡版本。

将 [nginx.conf](nginx.conf) 包含在目标 HTTPS 的 server 块，确保认证文件 `/etc/nginx/kuma-beta.htpasswd` 只有管理员和 Nginx 运行组可读。服务器仅需 Nginx、Python 3 和 SSH。发布用户需能写入 `/var/www/kuma/updates/v1/` 和同一文件系统上的 `/var/www/.kuma-updates-stage/`，后者不对外提供下载。检查 `nginx -t` 后平滑重载。首次上线应验证匿名测试渠道返回 401、正确访问码访问空渠道返回 204。对已有站点不要覆盖整个 server 配置。

## 本地签名与校验

先核验最终安装包，再生成签名。下载页、应用内更新包和版本清单来自同一批构建。Mac 需确认 DMG 中的应用与传给 `--app` 的目录逐文件一致。iOS 使用供用户自行签名的 IPA。Windows 和 Android 需核对导出文件名中的 Build、实际安装程序的架构及包内版本。Android 另核对签名指纹和单调递增的 versionCode。

以下示例从已安装项目依赖的仓库根目录运行，使用 Node.js 24 或更高版本和 Python 3。将 `VERSION`、`BUILD`、`INSTALLER` 和 `NOTES` 分别设为本次版本、Build、安装包路径和纯文本更新日志路径（UTF-8，最多 8192 字节）。输出目录需要位于本机非同步路径。保留每次的签名清单和最终文件，供复验或重试。

```sh
OUT="$HOME/Library/Application Support/Kuma Player Releases/updates-v1"
CHANNEL=beta
PLATFORM=windows
node tools/desktop-update-release.mjs --channel "$CHANNEL" --platform "$PLATFORM" \
  --version "$VERSION" --build "$BUILD" --package "$INSTALLER" --notes "$NOTES" --out "$OUT"
python3 tools/publish-player-updates.py --from "$OUT" --channel "$CHANNEL" \
  --platform "$PLATFORM" --dry-run
```

`PLATFORM` 可用 `macos`、`windows`、`ios` 或 `android`。仅 Mac 需要在签名命令中额外传入 `--app "/实际路径/Kuma Player.app"`。第二条命令中的 `--dry-run` 只校验本地清单签名和文件摘要，不连接服务器。重复验证已有产物时，只运行第二条命令即可。

## 经批准后发布单个平台

确认渠道、平台、校验值和外部可见范围后，将 `UPDATE_HOST` 设为已核对主机密钥的 SSH 主机别名。在上传命令中用 `--host "$UPDATE_HOST"` 替换 `--dry-run`。工具只传清单及其声明的文件，远端核对摘要后先放入版本目录，最后原子替换对应平台清单。中断时可使用同一份本地产物重试。正式版在明确批准公开时才将渠道改为 `stable`，重新生成该渠道的签名清单并校验后再上传。

出现错误版本时，先将相应渠道下的单个平台清单移到站点之外暂停推送。不要覆盖版本目录。发布修复需增加 Build 或版本号。暂停推送不会撤销已经下载或已安装的版本。

## 验证

```sh
node --test tests/desktop-update-release.test.mjs
python3 -B -m unittest discover -s tests -p test_publish_player_updates.py
npm test -- tests/unit/renderer/SoftwareUpdates.test.tsx tests/unit/renderer/PlayerBar.test.tsx
cargo test --locked -p kuma-tauri --lib updates::
```

Mac 私有渠道已有真实更新时，可设置 `KUMA_TEST_CODE_FILE` 指向本机访问码文件，再运行以下用例。测试用独立的临时资料库及应用目录，先确认篡改包被拒绝，再替换临时应用并核对代码签名、版本和 Build。不会启动播放器。

```sh
cargo test --locked -p kuma-tauri --lib verify_private_release_in_a_disposable_app_bundle -- --ignored
```
