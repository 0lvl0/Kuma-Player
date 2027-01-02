#[cfg(target_os = "android")]
mod android;
#[cfg(any(mobile, test))]
mod comic_import;
#[cfg(target_os = "macos")]
mod gallery_swipe;
#[cfg(all(desktop, not(feature = "smoke")))]
mod import;
#[cfg(any(target_os = "ios", test))]
mod import_files;
#[cfg(target_os = "ios")]
mod ios;
#[cfg(any(target_os = "android", test))]
mod local_network;
#[cfg(mobile)]
mod mobile;
// Exercise the mobile queue on every CI host without a platform decoder.
#[cfg(any(mobile, test))]
mod native_audio;
#[cfg(desktop)]
mod overlay;
mod scan_events;
#[cfg(all(desktop, feature = "smoke"))]
mod smoke;
#[cfg(target_os = "windows")]
mod tray;
mod updates;
#[cfg(all(not(feature = "smoke"), not(target_os = "android")))]
mod vault;
#[cfg(any(windows, test))]
mod windows_touchpad;
#[cfg(all(target_os = "android", not(feature = "smoke")))]
use android as vault;

use kuma_core::{library, Core};
use scan_events::ScanEvents;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
#[cfg(desktop)]
use tauri::WindowEvent;
use tauri::{
    AppHandle, Emitter, Manager, State, Theme, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};
use tauri_plugin_dialog::DialogExt;
#[cfg(desktop)]
use tauri_plugin_opener::OpenerExt;

fn message<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

fn allowed(url: &tauri::Url, label: &str) -> bool {
    let origin = match (url.scheme(), url.host_str()) {
        ("tauri", Some("localhost")) => {
            !cfg!(any(windows, target_os = "android")) && url.port().is_none()
        }
        ("http" | "https", Some("tauri.localhost")) => {
            cfg!(any(windows, target_os = "android")) && url.port().is_none()
        }
        ("http", Some("127.0.0.1")) if cfg!(debug_assertions) => url.port() == Some(1420),
        _ => false,
    };
    origin
        && url.username().is_empty()
        && url.password().is_none()
        && match label {
            "main" => matches!(url.path(), "" | "/" | "/index.html"),
            "subtitle" => url.path() == "/subtitle.html",
            _ => false,
        }
}
#[cfg(any(desktop, test))]
fn external(url: &tauri::Url) -> bool {
    if url.scheme() != "https"
        || url.host_str() != Some("www.dlsite.com")
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return false;
    }
    let Some(code) = ["/maniax/work/=/product_id/", "/home/work/=/product_id/"]
        .iter()
        .find_map(|prefix| url.path().strip_prefix(prefix))
        .and_then(|s| s.strip_suffix(".html"))
    else {
        return false;
    };
    ["RJ", "BJ", "VJ"].iter().any(|prefix| {
        code.strip_prefix(prefix)
            .is_some_and(|id| (6..=9).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_digit()))
    })
}
fn theme(core: &Core) -> Option<Theme> {
    match core.setting("app.appearance").as_str() {
        Some("light") => Some(Theme::Light),
        Some("dark") => Some(Theme::Dark),
        _ => None,
    }
}

#[cfg(desktop)]
fn reveal(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

fn flush_scan(app: &AppHandle) {
    app.state::<Mutex<ScanEvents>>()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .flush(|name, value| {
            let _ = app.emit_to("main", name, value);
        });
}

#[cfg(mobile)]
fn trim_media(core: &Arc<Core>) {
    use std::sync::atomic::{AtomicBool, Ordering};
    static TRIMMING: AtomicBool = AtomicBool::new(false);
    core.cancel_prefetch();
    if !TRIMMING.swap(true, Ordering::AcqRel) {
        let core = core.clone();
        tauri::async_runtime::spawn_blocking(move || {
            core.handle_memory_pressure();
            TRIMMING.store(false, Ordering::Release);
        });
    }
}

fn check_page(webview: &tauri::Webview) -> Result<(), String> {
    if !allowed(&webview.url().map_err(message)?, webview.label()) {
        return Err("不允许的播放器页面。".into());
    }
    Ok(())
}

#[cfg(desktop)]
#[tauri::command]
async fn work_image(
    window: WebviewWindow,
    core: State<'_, Arc<Core>>,
    url: String,
) -> Result<tauri::ipc::Response, String> {
    check_page(window.as_ref())?;
    if window.label() != "main" {
        return Err("仅主窗口可读取作品图片。".into());
    }
    core.read_work_image(&url)
        .await
        .map(tauri::ipc::Response::new)
}

#[tauri::command]
async fn player(
    window: WebviewWindow,
    core: State<'_, Arc<Core>>,
    channel: String,
    payload: Option<Value>,
) -> Result<Value, String> {
    #[cfg(not(target_os = "ios"))]
    check_page(window.as_ref())?;
    let app = window.app_handle();
    let p = payload.unwrap_or_default();
    #[cfg(desktop)]
    let mut p = p;
    let action = channel.as_str();
    #[cfg(target_os = "android")]
    android::check_local_network(&core, action, &p).await?;
    #[cfg(desktop)]
    if action == "window:drag" {
        window.start_dragging().map_err(message)?;
        return Ok(Value::Null);
    }
    #[cfg(desktop)]
    if window.label() == "subtitle" {
        return if action.starts_with("subtitleOverlay:") {
            overlay::handle(app, action, p).await
        } else {
            Err("字幕窗口无此权限。".into())
        };
    }
    #[cfg(all(desktop, feature = "smoke"))]
    if action.starts_with("smoke:") {
        if action == "smoke:closeAndReopen" {
            return smoke::close_and_reopen(app).await;
        }
        return smoke::handle(app, &core, action, p);
    }
    match action {
        "app:update" if window.label() == "main" => updates::handle(app, &core, p).await,
        // A renderer can request a picker, never authorize a path of its own.
        "voiceComic:addLocalFolder" if window.label() == "main" => {
            #[cfg(desktop)]
            {
                let picker = app
                    .dialog()
                    .file()
                    .set_title("选择本地音声漫画文件夹")
                    .set_parent(&window);
                let Some(path) = tokio::task::spawn_blocking(move || picker.blocking_pick_folder())
                    .await
                    .map_err(message)?
                else {
                    return Ok(json!({"cancelled":true}));
                };
                kuma_core::services::add_local_comic_folder(
                    &core,
                    path.into_path().map_err(message)?,
                )
                .await
            }
            #[cfg(mobile)]
            {
                comic_import::add(&window, core.inner().clone()).await
            }
        }
        #[cfg(mobile)]
        "diagnostics:resources" => Ok(native_audio::resource_snapshot(&core)),
        #[cfg(desktop)]
        "diagnostics:resources" => Ok(core.media_stats()),
        #[cfg(mobile)]
        "audio:command" => native_audio::command(p).await,
        #[cfg(mobile)]
        "window:videoStatusBarHidden" => {
            let hidden = p.as_bool().ok_or("状态栏参数无效。")?;
            #[cfg(target_os = "ios")]
            ios::set_video_status_bar_hidden(&window, hidden)?;
            #[cfg(target_os = "android")]
            android::set_video_status_bar_hidden(&window, hidden)?;
            Ok(Value::Null)
        }
        #[cfg(target_os = "ios")]
        "window:appearance" => {
            ios::set_appearance(&window, p.as_str().unwrap_or_default())?;
            Ok(Value::Null)
        }
        #[cfg(mobile)]
        "kikoeru:connect"
        | "kikoeru:removeConnection"
        | "library:clearRootIndex"
        | "library:clearPendingMetadataWorks"
        | "library:manageImport" => {
            let result = core.dispatch(action, p).await;
            if action == "library:manageImport" {
                flush_scan(app);
            }
            native_audio::revalidate().await;
            result
        }
        #[cfg(target_os = "ios")]
        "mediaCache:prefetchAudio" if !p.is_null() && !ios::may_prefetch() => {
            Ok(json!({"status":"skipped"}))
        }
        #[cfg(target_os = "android")]
        "mediaCache:prefetchAudio" if !p.is_null() && !android::may_prefetch() => {
            Ok(json!({"status":"skipped"}))
        }
        #[cfg(mobile)]
        "library:scan" => {
            let result = if p["rootPath"].is_null() {
                mobile::import(&window, &core, &p).await
            } else {
                core.dispatch(action, p).await
            };
            flush_scan(app);
            native_audio::revalidate().await;
            result
        }
        "app:version" => Ok(
            json!({"version":app.package_info().version.to_string(),"build":env!("KUMA_APP_BUILD")}),
        ),
        #[cfg(desktop)]
        "window:minimize" => window.minimize().map(|_| Value::Null).map_err(message),
        #[cfg(desktop)]
        "window:close" => window.close().map(|_| Value::Null).map_err(message),
        #[cfg(desktop)]
        "window:toggleMaximize" => {
            if window.is_maximized().map_err(message)? {
                window.unmaximize()
            } else {
                window.maximize()
            }
            .map_err(message)?;
            Ok(Value::Null)
        }
        #[cfg(desktop)]
        "window:isMaximized" => window.is_maximized().map(Value::Bool).map_err(message),
        #[cfg(target_os = "macos")]
        "window:gallerySwipes" => Ok(json!(app.try_state::<gallery_swipe::Available>().is_some())),
        #[cfg(windows)]
        "window:imageTouchpad" => {
            let main = window.clone();
            let enabled = p.as_bool().unwrap_or_default();
            window
                .run_on_main_thread(move || windows_touchpad::observe(&main, enabled))
                .map_err(message)?;
            Ok(Value::Null)
        }
        #[cfg(desktop)]
        "library:scan" => {
            if p["rootPath"].is_null() {
                let picker = app
                    .dialog()
                    .file()
                    .set_title("选择本地音声资料库")
                    .set_parent(&window);
                let Some(path) = tokio::task::spawn_blocking(move || picker.blocking_pick_folder())
                    .await
                    .map_err(message)?
                else {
                    return Ok(
                        json!({"cancelled":true,"rootPath":null,"works":[],"unclassifiedPaths":[]}),
                    );
                };
                let path = path.into_path().map_err(message)?;
                library::allow_scan(&core, &path)?;
                p["rootPath"] = json!(path);
            }
            let result = core.dispatch(action, p).await;
            // Also flush the partial, already indexed results if the scan failed.
            flush_scan(app);
            result
        }
        #[cfg(desktop)]
        "settings:update" => {
            let key = p["key"].as_str().unwrap_or("").to_owned();
            #[cfg(target_os = "windows")]
            let _writing = if key == "app.closeToTray" {
                Some(tray::PREFERENCE_WRITE.lock().await)
            } else {
                None
            };
            #[cfg(target_os = "windows")]
            let previous = key == "app.closeToTray" && core.setting(&key) == true;
            let result = core.dispatch(action, p).await?;
            if key == "app.appearance" {
                #[cfg(not(target_os = "windows"))]
                window.set_theme(theme(&core)).map_err(message)?;
                #[cfg(target_os = "windows")]
                {
                    // Keep WebView2's media query tied to the OS for "system".
                    // The frameless window draws its own chrome and theme.
                    window
                        .emit("kuma:appearance", core.setting(&key))
                        .map_err(message)?;
                    tray::refresh_icons(app, &core);
                }
            }
            #[cfg(target_os = "windows")]
            if key == "app.closeToTray" && tray::sync(app, &core).is_err() {
                core.set_setting("app.closeToTray", &json!(previous))?;
                let _ = tray::sync(app, &core);
                return Err("无法更新系统托盘，已保留原设置。".into());
            }
            Ok(result)
        }
        #[cfg(desktop)]
        c if c.starts_with("subtitleWindow:") => overlay::handle(app, c, p).await,
        _ => core.dispatch(action, p).await,
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    // Do not send activation or any test arguments to an already running player.
    #[cfg(all(desktop, not(feature = "smoke")))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _, _| reveal(app)));
    #[cfg(desktop)]
    let builder = builder.manage(overlay::Overlay::default());
    #[cfg(any(target_os = "macos", windows))]
    let builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    let builder = builder
        .manage(updates::Session::default())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(Mutex::new(ScanEvents::default()))
        .invoke_handler(|invoke| {
            // WebKit delivers iOS IPC on the main thread. Validate the live URL
            // here before spawning the async command. From a Tokio worker, url()
            // waits for tao's default run loop mode until UIKit ends a drag.
            #[cfg(target_os = "ios")]
            if let Err(error) = check_page(invoke.message.webview_ref()) {
                invoke.resolver.reject(error);
                return true;
            }
            #[cfg(desktop)]
            let handle: fn(tauri::ipc::Invoke<tauri::Wry>) -> bool =
                tauri::generate_handler![player, work_image];
            #[cfg(mobile)]
            let handle: fn(tauri::ipc::Invoke<tauri::Wry>) -> bool =
                tauri::generate_handler![player];
            handle(invoke)
        })
        .setup(|app| {
            #[cfg(not(feature = "smoke"))]
            let core = Core::with_key_source(app.path().app_data_dir()?, vault::key)?;
            #[cfg(all(desktop, feature = "smoke"))]
            let core = {
                let (core, fixture) = smoke::Fixture::create()?;
                app.manage(fixture);
                core
            };
            #[cfg(all(mobile, feature = "smoke"))]
            let core = {
                // Compile checks must not enable desktop test commands or
                // accidentally open a user's library on a mobile target.
                let temp = tempfile::tempdir()?;
                let core = Core::open(temp.path().join("profile"))?;
                app.manage(temp);
                core
            };
            // Snapshot the opened preferences before background jobs share
            // the store. Only these fixed literals enter the startup script.
            let initial_theme = theme(&core);
            let appearance = match initial_theme {
                Some(Theme::Light) => "light",
                Some(Theme::Dark) => "dark",
                _ => "system",
            };
            core.enable_image_updates();
            tauri::async_runtime::block_on(core.start_media())?;
            #[cfg(mobile)]
            {
                let handle = app.handle().clone();
                core.playback_samples(move |sample| {
                    let _ = handle.emit_to("main", "audio:state", sample);
                });
            }
            let handle = app.handle().clone();
            core.events(move |event, data| {
                handle
                    .state::<Mutex<ScanEvents>>()
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .send(event, data, |name, payload| {
                        let _ = handle.emit_to("main", name, payload);
                    });
            });
            app.manage(core.clone());
            #[cfg(mobile)]
            native_audio::attach(Arc::downgrade(&core));
            #[cfg(target_os = "ios")]
            ios::attach(Arc::downgrade(&core));
            #[cfg(target_os = "android")]
            android::attach(Arc::downgrade(&core));
            #[cfg(all(desktop, not(feature = "smoke")))]
            import::read_args(app.handle(), core.clone());
            #[cfg(desktop)]
            let links = app.handle().clone();
            let builder =
                WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()));
            let builder = builder.initialization_script(format!(
                "({})('{appearance}', {});",
                include_str!("startup-appearance.js"),
                cfg!(any(windows, mobile))
            ));
            #[cfg(all(desktop, feature = "smoke"))]
            let builder = builder
                .incognito(true)
                .initialization_script(include_str!("../tests/smoke.js"));
            #[cfg(mobile)]
            mobile::window(builder)?;
            #[cfg(desktop)]
            {
                let w = builder
                    .title("Kuma Player")
                    .inner_size(1180., 760.)
                    .min_inner_size(920., 620.)
                    .center()
                    .theme(if cfg!(windows) { None } else { initial_theme })
                    .decorations(!cfg!(target_os = "windows"))
                    .on_navigation(|url| allowed(url, "main"))
                    .on_new_window(move |url, _| {
                        if external(&url) {
                            let _ = links.opener().open_url(url.as_str(), None::<&str>);
                        }
                        tauri::webview::NewWindowResponse::Deny
                    })
                    .build()?;
                #[cfg(target_os = "windows")]
                let _ = tray::sync(app.handle(), &core);
                let main = w.clone();
                w.on_window_event(move |event| match event {
                    WindowEvent::CloseRequested { api, .. } => {
                        #[cfg(target_os = "windows")]
                        if tray::PREFERENCE_WRITE.try_lock().is_err() {
                            // Alt+F4 and the taskbar bypass our title bar. Let
                            // it finish or cancel the close with the same rules.
                            api.prevent_close();
                            let _ = main.emit("window:closeWhileSaving", ());
                            return;
                        }
                        #[cfg(target_os = "windows")]
                        if tray::hide_on_close(&main) {
                            api.prevent_close();
                            return;
                        }
                        if cfg!(target_os = "macos") && main.hide().is_ok() {
                            api.prevent_close();
                        } else if let Some(win) = main.app_handle().get_webview_window("subtitle") {
                            let _ = win.destroy();
                        }
                    }
                    #[cfg(target_os = "windows")]
                    WindowEvent::Resized(_) => {
                        if let Ok(b) = main.is_maximized() {
                            let _ = main.emit("window:maximizedChanged", b);
                        }
                    }
                    #[cfg(target_os = "windows")]
                    WindowEvent::ThemeChanged(_) => {
                        tray::refresh_icons(main.app_handle(), &core);
                    }
                    _ => {}
                });
            }
            Ok(())
        });
    #[cfg(target_os = "macos")]
    let mut stop_swipes = None;
    builder
        .build(tauri::generate_context!())
        .expect("无法启动 Kuma Player")
        .run(move |_app, _event| {
            #[cfg(mobile)]
            if matches!(
                _event,
                tauri::RunEvent::Resumed
                    | tauri::RunEvent::WindowEvent {
                        event: tauri::WindowEvent::Resumed,
                        ..
                    }
            ) {
                let _ = _app.emit_to("main", "kuma:resumed", ());
            }
            #[cfg(all(desktop, feature = "smoke"))]
            if let tauri::RunEvent::Exit = _event {
                if let Some(fixture) = _app.try_state::<smoke::Fixture>() {
                    fixture.close();
                }
            }
            #[cfg(target_os = "macos")]
            match _event {
                tauri::RunEvent::Ready => {
                    stop_swipes = _app
                        .get_webview_window("main")
                        .and_then(gallery_swipe::observe);
                    if stop_swipes.is_some() {
                        _app.manage(gallery_swipe::Available);
                    }
                }
                tauri::RunEvent::Exit => {
                    if let Some(stop) = stop_swipes.take() {
                        stop();
                    }
                }
                tauri::RunEvent::Reopen { .. } => reveal(_app),
                _ => {}
            }
        });
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn windows_are_isolated() {
        let u = |s: &str| tauri::Url::parse(s).unwrap();
        let web_origin = cfg!(any(windows, target_os = "android"));
        assert_eq!(
            allowed(&u("tauri://localhost/index.html"), "main"),
            !web_origin
        );
        assert_eq!(
            allowed(&u("http://tauri.localhost/index.html"), "main"),
            web_origin
        );
        assert_eq!(
            allowed(&u("https://tauri.localhost/subtitle.html"), "subtitle"),
            web_origin
        );
        assert!(!allowed(
            &u("http://tauri.localhost:9876/index.html"),
            "main"
        ));
        assert!(!allowed(&u("http://tauri.localhost/subtitle.html"), "main"));
        assert!(!allowed(&u("tauri://localhost/subtitle.html"), "main"));
        assert!(!allowed(&u("https://example.org/"), "main"));
        assert!(external(&u(
            "https://www.dlsite.com/maniax/work/=/product_id/RJ12345678.html"
        )));
        assert!(!external(&u(
            "https://www.dlsite.com/maniax/work/=/product_id/RJ12345678.html?url=x"
        )));
    }
}
