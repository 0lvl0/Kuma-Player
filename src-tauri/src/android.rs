//! JNI stays on the native side. Neither the document handles nor the decoder
//! command channel are exposed to the renderer.
use jni::{
    errors::Result as JniResult,
    objects::{JObject, JString, JValue},
    JNIEnv, JavaVM,
};
use kuma_core::Core;
use std::{
    ffi::OsString,
    fs::File,
    os::fd::FromRawFd,
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        OnceLock, Weak,
    },
};
use tauri_plugin_dialog::FilePath;

static CORE: OnceLock<Weak<Core>> = OnceLock::new();
static MAY_PREFETCH: AtomicBool = AtomicBool::new(false);

pub fn attach(core: Weak<Core>) {
    if CORE.set(core).is_ok() {
        // Monitoring is optional. If Android denies network state access, only
        // speculative transfers are disabled; normal playback stays available.
        let _ = application("无法监听网络状态。", |env, app| {
            env.call_method(app, "monitorPlaybackResources", "()V", &[])?
                .v()
        });
    }
}

pub fn may_prefetch() -> bool {
    MAY_PREFETCH.load(Ordering::Acquire)
}

pub fn install_update(path: &str, version: &str) -> Result<bool, String> {
    const FAILED: &str = "无法打开系统安装器，请回到播放器重试或选择手动下载。";
    let status: String = application(FAILED, |env, app| {
        let path = env.new_string(path)?;
        let version = env.new_string(version)?;
        let result = env
            .call_method(
                app,
                "installUpdate",
                "(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;",
                &[JValue::Object(&path), JValue::Object(&version)],
            )?
            .l()?;
        let text: String = env.get_string(&JString::from(result))?.into();
        Ok(text)
    })?;
    match status.as_str() {
        "opened" => Ok(true),
        "permission" => Ok(false),
        "signature" => Err("APK 签名与当前应用不一致，请保留原应用并核对来源。".into()),
        "old" => Err("APK 的系统版本号不高于当前应用，无法升级。".into()),
        _ => Err("更新包校验失败，已停止安装。请重新下载。".into()),
    }
}

pub fn set_video_status_bar_hidden(
    window: &tauri::WebviewWindow,
    hidden: bool,
) -> Result<(), String> {
    window
        .with_webview(move |view| {
            view.jni_handle().exec(move |env, activity, _| {
                let args = [JValue::Bool(hidden.into())];
                if env
                    .call_method(activity, "setVideoStatusBarHidden", "(Z)V", &args)
                    .is_err()
                {
                    let _ = env.exception_clear();
                }
            });
        })
        .map_err(super::message)
}

pub fn audio_command(json: &str) -> Result<(), String> {
    application("系统音频服务暂时不可用。", |env, app| {
        let command = env.new_string(json)?;
        env.call_method(
            app,
            "audioCommand",
            "(Ljava/lang/String;)V",
            &[JValue::Object(&command)],
        )?
        .v()
    })
}

#[no_mangle]
pub extern "system" fn Java_org_kumaplayer_mobile_KumaApplication_audioEvent(
    mut env: JNIEnv,
    _app: JObject,
    payload: JString,
) {
    let Ok(text) = env.get_string(&payload) else {
        return;
    };
    let json: String = text.into();
    crate::native_audio::receive(&json);
}

// Called directly by Android even when the WebView is suspended.
#[no_mangle]
pub extern "system" fn Java_org_kumaplayer_mobile_KumaApplication_networkChanged(
    _env: JNIEnv,
    _app: JObject,
) {
    if let Some(core) = CORE.get().and_then(Weak::upgrade) {
        core.network_changed();
    }
}

#[no_mangle]
pub extern "system" fn Java_org_kumaplayer_mobile_KumaApplication_prefetchChanged(
    _env: JNIEnv,
    _app: JObject,
    allowed: jni::sys::jboolean,
) {
    if MAY_PREFETCH.swap(allowed != 0, Ordering::AcqRel) && allowed == 0 {
        if let Some(core) = CORE.get().and_then(Weak::upgrade) {
            core.cancel_prefetch();
        }
    }
}

#[no_mangle]
pub extern "system" fn Java_org_kumaplayer_mobile_KumaApplication_memoryPressure(
    _env: JNIEnv,
    _app: JObject,
) {
    if let Some(core) = CORE.get().and_then(Weak::upgrade) {
        super::trim_media(&core);
        core.emit("kuma:android-resource", "memory-warning".into());
    }
}

fn application<T>(
    failure: &str,
    call: impl FnOnce(&mut JNIEnv<'_>, &JObject<'_>) -> JniResult<T>,
) -> Result<T, String> {
    let context = ndk_context::android_context();
    // SAFETY: Tauri's Android runtime installs the process VM and keeps a global
    // reference to the Application. JObject is repr(transparent). Borrow the
    // reference for this call only, without taking ownership or deleting it.
    let vm = unsafe { JavaVM::from_raw(context.vm().cast()) }.map_err(|_| failure)?;
    let raw = context.context();
    if raw.is_null() {
        return Err(failure.into());
    }
    let app = unsafe { &*std::ptr::from_ref(&raw).cast::<JObject<'static>>() };
    let mut env = vm.attach_current_thread().map_err(|_| failure)?;
    let result = env.with_local_frame(12, |env| call(env, app));
    if result.is_err() {
        // A Java exception must not leak into the next request on a pooled thread.
        let _ = env.exception_clear();
    }
    result.map_err(|_| failure.to_owned())
}

#[cfg(not(feature = "smoke"))]
pub fn key() -> Result<[u8; 32], String> {
    use jni::objects::JByteArray;
    const ERROR: &str = "系统密钥库不可用，请解锁设备后重试。";
    application(ERROR, |env, app| {
        let bytes = JByteArray::from(env.call_method(app, "playerKey", "()[B", &[])?.l()?);
        env.convert_byte_array(bytes)
    })?
    .try_into()
    .map_err(|_| ERROR.to_owned())
}

fn uri(file: &FilePath) -> Result<&str, String> {
    match file {
        FilePath::Url(url) if url.scheme() == "content" && url.has_host() => Ok(url.as_str()),
        _ => Err("请从系统文件选择器选择文档。".into()),
    }
}

pub fn pick_comic_folder() -> Result<Option<FilePath>, String> {
    let choice = application(
        "无法打开文件夹选择器，请返回应用后重试。",
        |env, app| {
            let value = env
                .call_method(app, "pickComicFolder", "()Ljava/lang/String;", &[])?
                .l()?;
            if value.is_null() {
                return Ok(None);
            }
            let text: String = env.get_string(&JString::from(value))?.into();
            let Ok(path) = text.parse::<FilePath>();
            Ok(Some(path))
        },
    )?;
    if let Some(path) = &choice {
        uri(path)?;
    }
    Ok(choice)
}

pub type ComicChild = (String, bool, FilePath, Option<u64>);

pub fn comic_children(folder: &FilePath) -> Result<Vec<ComicChild>, String> {
    let parent = uri(folder)?;
    const ERROR: &str = "无法完整读取漫画文件夹，请检查文件是否已下载并重新选择。";
    let rows: String = application(ERROR, |env, app| {
        let argument = env.new_string(parent)?;
        let value = env
            .call_method(
                app,
                "comicChildren",
                "(Ljava/lang/String;)Ljava/lang/String;",
                &[JValue::Object(&argument)],
            )?
            .l()?;
        let text: String = env.get_string(&JString::from(value))?.into();
        Ok(text)
    })?;
    let children: Vec<ComicChild> = serde_json::from_str(&rows).map_err(|_| ERROR)?;
    for (_, _, file, _) in &children {
        uri(file)?;
    }
    Ok(children)
}

pub fn display_name(file: &FilePath) -> Result<OsString, String> {
    let uri = uri(file)?;
    let name: String = application("无法读取文件名，请重新选择。", |env, app| {
        let argument = env.new_string(uri)?;
        let value = env
            .call_method(
                app,
                "documentName",
                "(Ljava/lang/String;)Ljava/lang/String;",
                &[JValue::Object(&argument)],
            )?
            .l()?;
        let text: String = env.get_string(&JString::from(value))?.into();
        Ok(text)
    })?;
    if name.contains(['\0', '\\']) || Path::new(&name).file_name() != Some(name.as_ref()) {
        return Err("所选文档的文件名无效。".into());
    }
    Ok(name.into())
}

pub fn open(file: &FilePath) -> Result<File, String> {
    let uri = uri(file)?;
    let error = "无法读取文档，请检查授权后重新选择。";
    let fd = application(error, |env, app| {
        let argument = env.new_string(uri)?;
        env.call_method(
            app,
            "openDocument",
            "(Ljava/lang/String;)I",
            &[JValue::Object(&argument)],
        )?
        .i()
    })?;
    if fd < 0 {
        return Err(error.into());
    }
    // SAFETY: ParcelFileDescriptor.detachFd transfers sole ownership to Rust.
    Ok(unsafe { File::from_raw_fd(fd) })
}

// Only an explicit setup may open the permission sheet. If Android revoked
// a saved source's grant, explain how to restore it without prompting on boot.
pub async fn check_local_network(
    core: &std::sync::Arc<Core>,
    action: &str,
    payload: &serde_json::Value,
) -> Result<(), String> {
    use super::local_network::local_address;
    use serde_json::{json, Value};
    const DENIED: &str = "请在系统设置中允许 Kuma Player 访问局域网设备。";
    let explicit = match action {
        "routes:save" if payload["mode"] != "primary" => {
            Some((&payload["alternate"], payload["service"] == "kikoeru"))
        }
        "kikoeru:connect" => Some((&payload["serverUrl"], true)),
        "nasDownload:configure" if payload["mode"] == "native" => None,
        "voiceComic:setup" | "nasDownload:configure" => Some((&payload["serviceUrl"], false)),
        _ => None,
    };
    let saved = match action {
        "nasDownload:configure" if payload["mode"] == "native" => Some("library:listRoots"),
        "nasDownload:nativeTargets" => Some("library:listRoots"),
        "nasDownload:config" if payload["resume"] == true => Some("nasDownload:config"),
        "library:offline" if matches!(payload["op"].as_str(), Some("download" | "sizes")) => {
            Some("library:listRoots")
        }
        "kikoeru:listWorks"
        | "kikoeru:getWork"
        | "kikoeru:getTracks"
        | "kikoeru:listTags"
        | "kikoeru:prepareDelete"
        | "kikoeru:deleteWork" => Some("library:listRoots"),
        "voiceComic:listWorks" if payload["mode"] != "selection" => Some("voiceComic:getConfig"),
        "voiceComic:startScan" | "voiceComic:getScanStatus" => Some("voiceComic:getConfig"),
        "nasDownload:status"
        | "nasDownload:jobs"
        | "nasDownload:preview"
        | "nasDownload:enqueue"
        | "nasDownload:pause"
        | "nasDownload:retry" => Some("nasDownload:config"),
        _ => None,
    };
    let prompt = if let Some((address, host_port)) = explicit {
        if !address
            .as_str()
            .is_some_and(|raw| local_address(raw, host_port))
        {
            return Ok(());
        }
        true
    } else if saved.is_some() {
        false
    } else {
        return Ok(());
    };
    let granted = tokio::task::spawn_blocking(move || {
        application("无法核对局域网访问权限。", |env, app| {
            let method = if prompt {
                "allowLocalNetwork"
            } else {
                "localNetworkAllowed"
            };
            env.call_method(app, method, "()Z", &[])?.z()
        })
    })
    .await
    .map_err(super::message)??;
    if granted {
        return Ok(());
    }
    let Some(query) = saved else {
        return Err(DENIED.into());
    };
    let (service, primary) = if query == "library:listRoots" {
        let root_id = if action == "library:offline" {
            payload["workId"]
                .as_str()
                .and_then(|id| id.strip_prefix("kikoeru:root-"))
                .and_then(|tail| tail.split_once(':'))
                .and_then(|(id, _)| id.parse::<u64>().ok())
        } else if action.starts_with("nasDownload:") {
            payload["kikoeruRootId"].as_u64()
        } else {
            payload["rootId"].as_u64()
        };
        let roots = core
            .dispatch(query, json!({"checkReachability":false,"type":"kikoeru"}))
            .await?;
        let path = roots
            .as_array()
            .and_then(|rows| rows.iter().find(|root| root["id"].as_u64() == root_id))
            .and_then(|root| root["path"].as_str())
            .unwrap_or_default();
        ("kikoeru", path.to_owned())
    } else {
        let config = core.dispatch(query, Value::Null).await?;
        (
            if query == "voiceComic:getConfig" {
                "comic"
            } else if config["mode"] == "native" {
                "kikoeru"
            } else {
                "nas"
            },
            config["serviceUrl"].as_str().unwrap_or_default().to_owned(),
        )
    };
    if local_address(&primary, false) {
        let route = core
            .dispatch("routes:get", json!({"service":service,"primary":primary}))
            .await?;
        let remote = route["alternate"]
            .as_str()
            .is_some_and(|s| !s.is_empty() && !local_address(s, false));
        if !remote || route["mode"] == "primary" {
            return Err(DENIED.into());
        }
    }
    Ok(())
}
