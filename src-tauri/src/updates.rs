// Only the signed release checked by this process can be downloaded or installed.
// The public Releases link is fixed and never accepts a renderer-supplied URL.
use base64::{engine::general_purpose::STANDARD, Engine};
use kuma_core::Core;
use minisign_verify::{PublicKey, Signature};
use reqwest::{Client, StatusCode};
use semver::Version;
use serde_json::{json, Value};
use std::{sync::Arc, time::Duration};
use tauri::{AppHandle, Manager, Runtime};
use tauri_plugin_opener::OpenerExt;
#[cfg(any(target_os = "macos", windows))]
use tauri_plugin_updater::UpdaterExt;

const BASE: &str = "https://kikoclaw.cloud/kuma/updates/v1";
const RELEASES: &str = "https://github.com/0lvl0/Kuma-Player/releases";
const PLATFORM: &str = std::env::consts::OS;
const BETA_SECRET: &str = "updates.beta.v1";
const INVALID: &str = "更新信息验证失败，请稍后重试。";
const NETWORK: &str = "无法连接更新服务，请检查网络后重试。";
const RECHECK: &str = "请重新检查更新。";
#[cfg(any(target_os = "macos", windows, target_os = "android", test))]
const BAD_PACKAGE: &str = "更新包校验失败，已停止安装。请重新下载。";

#[cfg(any(target_os = "android", test))]
mod apk;
#[cfg(target_os = "android")]
use apk::download;
#[cfg(any(target_os = "macos", windows))]
mod cache;

// Only a currently authorized check may replace the session. Never keep the
// package lock across a network check (a manual choice can supersede it).
#[derive(Default)]
struct Checks {
    latest: u64,
    stop: Option<tokio::sync::oneshot::Sender<()>>,
}

impl Checks {
    fn start(
        &mut self,
        id: Option<u64>,
    ) -> Result<(u64, tokio::sync::oneshot::Receiver<()>), &'static str> {
        let id = id.unwrap_or_else(|| self.latest.saturating_add(1));
        if id <= self.latest {
            return Err(RECHECK);
        }
        let (stop, cancelled) = tokio::sync::oneshot::channel();
        self.latest = id;
        self.stop = Some(stop);
        Ok((id, cancelled))
    }

    fn cancel(&mut self, id: u64) {
        if id >= self.latest {
            self.latest = id;
            self.stop = None;
        }
    }

    fn finish(&mut self, id: u64) -> bool {
        self.latest == id && self.stop.take().is_some()
    }
}

#[derive(Default)]
pub struct Session {
    checks: std::sync::Mutex<Checks>,
    current: tokio::sync::Mutex<Option<Release>>,
    #[cfg(any(target_os = "macos", windows, target_os = "android"))]
    cancel: std::sync::Mutex<Option<tokio::sync::oneshot::Sender<()>>>,
}

struct Release {
    manifest: Value,
    page: String,
    #[cfg(any(target_os = "macos", windows))]
    package: Option<Arc<Vec<u8>>>,
    #[cfg(target_os = "android")]
    package: Option<tempfile::TempPath>,
}

fn decode(text: &str) -> Option<String> {
    String::from_utf8(STANDARD.decode(text.trim()).ok()?).ok()
}

fn verify(key: &str, signature: &str, bytes: &[u8]) -> Option<()> {
    let key = PublicKey::decode(&decode(key)?).ok()?;
    let sig = Signature::decode(&decode(signature)?).ok()?;
    key.verify(bytes, &sig, true).ok()
}

fn manifest(bytes: &[u8], key: &str) -> Result<Value, &'static str> {
    let envelope: Value = serde_json::from_slice(bytes).map_err(|_| INVALID)?;
    let text = envelope["payload"].as_str().ok_or(INVALID)?;
    verify(
        key,
        envelope["signature"].as_str().ok_or(INVALID)?,
        text.as_bytes(),
    )
    .ok_or(INVALID)?;
    serde_json::from_str(text).map_err(|_| INVALID)
}

fn select(
    data: Value,
    channel: &str,
    platform: &str,
    current: &Version,
    build: u32,
) -> Result<Option<Release>, &'static str> {
    let version = Version::parse(data["version"].as_str().ok_or(INVALID)?).map_err(|_| INVALID)?;
    let number = data["build"]
        .as_u64()
        .and_then(|n| u32::try_from(n).ok())
        .filter(|&n| n > 0)
        .ok_or(INVALID)?;
    if data["channel"] != channel
        || data["platform"] != platform
        || !version.pre.is_empty()
        || !version.build.is_empty()
        || !data["notes"].is_string()
        || !data["pub_date"].is_string()
    {
        return Err(INVALID);
    }
    let page = format!("{BASE}/{channel}/{platform}/{version}-{number}/");
    let suffix = match platform {
        "macos" => "app.tar.gz",
        "windows" => "exe",
        "ios" | "android" => "",
        _ => return Err(INVALID),
    };
    if !suffix.is_empty()
        && (data["url"] != format!("{page}KumaPlayer-{version}-{number}-{platform}.{suffix}")
            || !data["signature"].is_string())
    {
        return Err(INVALID);
    }
    if (&version, number) <= (current, build) {
        return Ok(None);
    }
    Ok(Some(Release {
        manifest: data,
        page,
        #[cfg(any(target_os = "macos", windows, target_os = "android"))]
        package: None,
    }))
}

// Do not follow redirects, even within the site. Beta credentials are scoped
// to this one host and are never put into download links or renderer state.
async fn fetch<W: tokio::io::AsyncWrite + Unpin>(
    url: &str,
    password: Option<&str>,
    max: usize,
    timeout: Duration,
    mut sink: W,
    mut progress: impl FnMut(usize, Option<u64>),
) -> Result<Option<W>, &'static str> {
    use tokio::io::AsyncWriteExt;
    const WRITE_ERROR: &str = "无法保存更新包，请检查存储空间后重试。";
    let client = Client::builder()
        .https_only(true)
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(10))
        .timeout(timeout)
        .build()
        .map_err(|_| NETWORK)?;
    let mut request = client.get(url);
    if let Some(code) = password {
        request = request.basic_auth("kuma", Some(code));
    }
    let mut response = request.send().await.map_err(|_| NETWORK)?;
    match response.status() {
        StatusCode::NO_CONTENT => return Ok(None),
        StatusCode::UNAUTHORIZED => return Err("请输入测试版访问码。"),
        StatusCode::OK => (),
        _ => return Err(NETWORK),
    }
    let len = response.content_length();
    if len.is_some_and(|n| n > max as u64) {
        return Err(INVALID);
    }
    let mut downloaded = 0;
    while let Some(bytes) = response.chunk().await.map_err(|_| NETWORK)? {
        if bytes.len() > max - downloaded {
            return Err(INVALID);
        }
        sink.write_all(&bytes).await.map_err(|_| WRITE_ERROR)?;
        downloaded += bytes.len();
        progress(downloaded, len);
    }
    sink.flush().await.map_err(|_| WRITE_ERROR)?;
    Ok(Some(sink))
}

async fn access_code(
    core: &Arc<Core>,
    channel: &str,
    input: Option<&str>,
) -> Result<Option<String>, String> {
    if channel != "beta" {
        return Ok(None);
    }
    if let Some(code) = input.filter(|s| !s.is_empty()) {
        if code.len() > 256 || code.contains(['\r', '\n']) {
            return Err("请输入测试版访问码。".into());
        }
        return Ok(Some(code.to_owned()));
    }
    let core = core.clone();
    tokio::task::spawn_blocking(move || core.secret(BETA_SECRET))
        .await
        .map_err(|_| "无法读取测试版访问码。")?
}

fn endpoint(channel: &str) -> String {
    format!("{BASE}/{channel}/{PLATFORM}.json")
}

async fn check<R: Runtime>(
    app: &AppHandle<R>,
    core: &Arc<Core>,
    channel: &str,
    input: Option<&str>,
) -> Result<Option<Release>, String> {
    let password = access_code(core, channel, input).await?;
    let response = fetch(
        &endpoint(channel),
        password.as_deref(),
        128 * 1024,
        Duration::from_secs(15),
        Vec::new(),
        |_, _| {},
    )
    .await?;
    let release = match response {
        None => None,
        Some(bytes) => {
            let key = app
                .config()
                .plugins
                .0
                .get("updater")
                .and_then(|v| v["pubkey"].as_str())
                .ok_or(INVALID)?;
            let data = manifest(&bytes, key)?;
            select(
                data,
                channel,
                PLATFORM,
                &app.package_info().version,
                env!("KUMA_APP_BUILD").parse().map_err(|_| INVALID)?,
            )?
        }
    };
    if channel == "beta" && input.is_some_and(|s| !s.is_empty()) {
        let core = core.clone();
        let code = password.ok_or(INVALID)?;
        tokio::task::spawn_blocking(move || core.set_secret(BETA_SECRET, &code))
            .await
            .map_err(|_| "无法保存测试版访问码。")??;
    }
    Ok(release)
}

#[cfg(any(target_os = "macos", windows))]
fn updater<R: Runtime>(
    app: &AppHandle<R>,
    channel: &str,
    release: &Release,
) -> Result<tauri_plugin_updater::Update, &'static str> {
    // select() already compared the signed numeric Build for same-version updates.
    let builder = app.updater_builder();
    // The default hook destroys the window resources before ShellExecuteW can
    // report a blocked installer. Keep the UI alive for a manual download.
    #[cfg(windows)]
    let builder = {
        let app = app.clone();
        builder.on_before_exit(move || {
            if let Some(tray) = app.tray_by_id("player") {
                let _ = tray.set_visible(false);
            }
        })
    };
    builder
        .endpoints(vec![endpoint(channel).parse().map_err(|_| INVALID)?])
        .map_err(|_| INVALID)?
        .version_comparator(|current, remote| remote.version >= current)
        .build()
        .map_err(|_| INVALID)?
        .restore_update(release.manifest.clone())
        .map_err(|_| INVALID)?
        .ok_or(RECHECK)
}

#[cfg(any(target_os = "macos", windows))]
async fn restore_package<R: Runtime>(
    app: &AppHandle<R>,
    channel: &str,
    mut release: Option<Release>,
) -> Option<Release> {
    let Ok(root) = app.path().app_cache_dir() else {
        return release;
    };
    if let Some(next) = release.as_mut() {
        let Ok(update) = updater(app, channel, next) else {
            return release;
        };
        let manifest = next.manifest.clone();
        next.package = tokio::task::spawn_blocking(move || {
            cache::load(&root, &manifest, |bytes| update.verify(bytes).is_ok()).map(Arc::new)
        })
        .await
        .ok()
        .flatten();
    } else {
        let channel = channel.to_owned();
        let _ = tokio::task::spawn_blocking(move || cache::prune(&root, &channel)).await;
    }
    release
}

async fn refresh<R: Runtime>(
    app: &AppHandle<R>,
    core: &Arc<Core>,
    channel: &str,
    payload: &Value,
    session: &Session,
) -> Result<Value, String> {
    let (id, cancelled) = session
        .checks
        .lock()
        .map_err(|_| RECHECK)?
        .start(payload["id"].as_u64())?;
    let fetch = async {
        let next = check(app, core, channel, payload["code"].as_str().map(str::trim)).await?;
        #[cfg(any(target_os = "macos", windows))]
        let next = restore_package(app, channel, next).await;
        Ok::<_, String>(next)
    };
    let result = tokio::select! {
        biased;
        _ = cancelled => return Err(RECHECK.into()),
        result = fetch => result,
    };
    let mut slot = session.current.try_lock().map_err(|_| RECHECK)?;
    if !session.checks.lock().map_err(|_| RECHECK)?.finish(id) {
        return Err(RECHECK.into());
    }
    // An offline recheck must not clear the last valid release.
    *slot = result?;
    Ok(slot.as_ref().map_or(Value::Null, |release| {
        let data = &release.manifest;
        #[cfg(any(target_os = "macos", windows))]
        let cached = release.package.is_some();
        #[cfg(not(any(target_os = "macos", windows)))]
        let cached = false;
        json!({"version":data["version"],"build":data["build"],"notes":data["notes"],"date":data["pub_date"],"cached":cached})
    }))
}

#[cfg(any(target_os = "macos", windows, target_os = "android"))]
async fn fetch_package<R: Runtime, W: tokio::io::AsyncWrite + Unpin>(
    app: &AppHandle<R>,
    core: &Arc<Core>,
    channel: &str,
    url: &str,
    sink: W,
) -> Result<W, String> {
    use tauri::Emitter;
    let password = access_code(core, channel, None).await?;
    let mut last = std::time::Instant::now();
    Ok(fetch(
        url,
        password.as_deref(),
        256 * 1024 * 1024,
        Duration::from_secs(600),
        sink,
        |downloaded, total| {
            if last.elapsed() >= Duration::from_millis(100) || total == Some(downloaded as u64) {
                let _ = app.emit_to(
                    "main",
                    "app:updateProgress",
                    json!({"downloaded":downloaded,"total":total}),
                );
                last = std::time::Instant::now();
            }
        },
    )
    .await?
    .ok_or(BAD_PACKAGE)?)
}

#[cfg(any(target_os = "macos", windows))]
async fn download<R: Runtime>(
    app: &AppHandle<R>,
    core: &Arc<Core>,
    channel: &str,
    release: &Release,
) -> Result<Arc<Vec<u8>>, String> {
    let update = updater(app, channel, release)?;
    let bytes = fetch_package(app, core, channel, update.download_url.as_str(), Vec::new()).await?;
    update.verify(&bytes).map_err(|_| BAD_PACKAGE)?;
    Ok(Arc::new(bytes))
}

#[cfg(any(target_os = "macos", windows))]
async fn install<R: Runtime>(
    app: &AppHandle<R>,
    channel: &str,
    release: &Release,
) -> Result<Value, String> {
    let package = release.package.clone().ok_or(RECHECK)?;
    if cfg!(debug_assertions) {
        return Err("开发环境不支持安装更新，请手动下载。".into());
    }
    #[cfg(target_os = "macos")]
    {
        let exe = std::env::current_exe().map_err(|_| INVALID)?;
        if !exe.ends_with("Contents/MacOS/kuma-tauri")
            || exe.starts_with("/Volumes")
            || exe
                .components()
                .any(|part| part.as_os_str() == "AppTranslocation")
        {
            return Err("请先将 Kuma Player 拖入“应用程序”并从那里打开，再安装更新。".into());
        }
    }
    let update = updater(app, channel, release)?;
    let result = tokio::task::spawn_blocking(move || update.install(package.as_slice())).await;
    #[cfg(windows)]
    if app.state::<Arc<Core>>().setting("app.closeToTray") == true {
        if let Some(tray) = app.tray_by_id("player") {
            let _ = tray.set_visible(true);
        }
    }
    result
        .map_err(|_| BAD_PACKAGE)?
        .map_err(|_| "安装未完成，请重试或选择手动下载。")?;
    // On Windows the NSIS installer takes over and relaunches the app.
    app.restart()
}

// An in-flight check can finish on the host just before its reply is
// discarded in the UI. Never act on a release the user did not choose.
fn matches_choice(manifest: &Value, channel: &str, payload: &Value) -> bool {
    manifest["channel"] == channel
        && manifest["version"] == payload["version"]
        && manifest["build"] == payload["build"]
}

// iOS checks the same signed manifests but leaves installation to the user.
fn supports_channel_op(platform: &str, op: &str) -> bool {
    match platform {
        "macos" | "windows" | "android" => true,
        "ios" => matches!(op, "hasCode" | "check" | "cancelCheck" | "open"),
        _ => false,
    }
}

pub async fn handle<R: Runtime>(
    app: &AppHandle<R>,
    core: &Arc<Core>,
    payload: Value,
) -> Result<Value, String> {
    if cfg!(feature = "smoke") {
        return Err("测试环境已停用软件更新。".into());
    }
    let op = payload["op"].as_str().ok_or(INVALID)?;
    let browser = cfg!(target_os = "ios").then_some("inAppBrowser");
    if !supports_channel_op(PLATFORM, op) {
        if op != "releases" {
            return Err("此设备不支持应用内更新。".into());
        }
        app.opener()
            .open_url(RELEASES, browser)
            .map_err(|_| "无法打开发布页。")?;
        return Ok(Value::Null);
    }
    let channel = payload["channel"]
        .as_str()
        .filter(|v| matches!(*v, "stable" | "beta"))
        .ok_or(INVALID)?;
    if op == "hasCode" {
        if channel != "beta" {
            return Err(INVALID.into());
        }
        let core = core.clone();
        return tokio::task::spawn_blocking(move || core.has_secret(BETA_SECRET))
            .await
            .map_err(|_| "无法读取测试版访问码状态。")?
            .map(Value::Bool);
    }
    let session = app.state::<Session>();
    if op == "cancelCheck" {
        session
            .checks
            .lock()
            .map_err(|_| RECHECK)?
            .cancel(payload["id"].as_u64().ok_or(INVALID)?);
        return Ok(Value::Null);
    }
    if op == "check" {
        return refresh(app, core, channel, &payload, &session).await;
    }
    #[cfg(any(target_os = "macos", windows, target_os = "android"))]
    if op == "cancel" {
        if let Some(stop) = session.cancel.lock().map_err(|_| RECHECK)?.take() {
            let _ = stop.send(());
        }
        let mut slot = session.current.lock().await;
        if let Some(release) = slot.as_mut().filter(|r| r.manifest["channel"] == channel) {
            release.package = None;
        }
        return Ok(Value::Null);
    }
    let mut slot = session
        .current
        .try_lock()
        .map_err(|_| "正在处理更新，请稍后再试。")?;
    let release = slot
        .as_mut()
        .filter(|r| matches_choice(&r.manifest, channel, &payload))
        .ok_or(RECHECK)?;
    match op {
        "open" => {
            app.opener()
                .open_url(&release.page, browser)
                .map_err(|_| "无法打开下载页，请稍后重试。")?;
            Ok(Value::Null)
        }
        #[cfg(target_os = "android")]
        "install" => apk::install(release).await,
        #[cfg(any(target_os = "macos", windows, target_os = "android"))]
        "download" => {
            let (stop, cancelled) = tokio::sync::oneshot::channel();
            *session.cancel.lock().map_err(|_| RECHECK)? = Some(stop);
            release.package = None;
            let result = tokio::select! {
                _ = cancelled => Err("已取消下载。".to_string()),
                result = download(app, core, channel, release) => result,
            };
            session.cancel.lock().map_err(|_| RECHECK)?.take();
            release.package = Some(result?);
            #[cfg(target_os = "android")]
            let retained = false;
            #[cfg(any(target_os = "macos", windows))]
            let retained =
                if let (Ok(root), Some(bytes)) = (app.path().app_cache_dir(), &release.package) {
                    let manifest = release.manifest.clone();
                    let bytes = bytes.clone();
                    tokio::task::spawn_blocking(move || cache::save(&root, &manifest, &bytes))
                        .await
                        .unwrap_or(false)
                } else {
                    false
                };
            Ok(json!({ "retained": retained }))
        }
        #[cfg(any(target_os = "macos", windows))]
        "install" => install(app, channel, release).await,
        _ => Err("此设备不支持该更新操作。".into()),
    }
}

#[cfg(test)]
mod tests;
