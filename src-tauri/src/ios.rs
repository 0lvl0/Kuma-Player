//! UIKit callbacks are installed before the Tauri event loop. Keep only a weak
//! handle here, including when the WebView is reloaded or the host exits.
use kuma_core::Core;
use std::sync::{
    atomic::{AtomicI32, Ordering},
    OnceLock, Weak,
};

static CORE: OnceLock<Weak<Core>> = OnceLock::new();
static NETWORK: AtomicI32 = AtomicI32::new(0);
type Appearance = extern "C" fn(*mut std::ffi::c_void, i32);
static APPEARANCE: OnceLock<Appearance> = OnceLock::new();
type VideoStatusBar = extern "C" fn(*mut std::ffi::c_void, bool);
static VIDEO_STATUS_BAR: OnceLock<VideoStatusBar> = OnceLock::new();

#[no_mangle]
pub extern "C" fn kuma_register_video_status_bar(callback: VideoStatusBar) {
    let _ = VIDEO_STATUS_BAR.set(callback);
}

pub fn set_video_status_bar_hidden(
    window: &tauri::WebviewWindow,
    hidden: bool,
) -> Result<(), String> {
    let callback = *VIDEO_STATUS_BAR.get().ok_or("系统状态栏尚未就绪。")?;
    window
        .with_webview(move |view| callback(view.view_controller(), hidden))
        .map_err(super::message)
}

#[no_mangle]
pub extern "C" fn kuma_register_appearance(callback: Appearance) {
    let _ = APPEARANCE.set(callback);
}

pub fn set_appearance(window: &tauri::WebviewWindow, value: &str) -> Result<(), String> {
    let style = match value {
        "system" => 0,
        "light" => 1,
        "dark" => 2,
        _ => return Err("未知的外观设置。".into()),
    };
    let callback = *APPEARANCE.get().ok_or("系统外观尚未就绪。")?;
    // Borrow only this WebView on the UI thread, including in split view.
    window
        .with_webview(move |webview| callback(webview.inner(), style))
        .map_err(super::message)
}

pub fn attach(core: Weak<Core>) {
    let _ = CORE.set(core);
}

pub fn may_prefetch() -> bool {
    // Default to no speculative transfers until an unmetered path is confirmed.
    NETWORK.load(Ordering::Relaxed) == 11
}

// Called by the iOS host on its main dispatch queue. Keep these codes in sync
// with the AppEvent raw values in main.swift. No pointers cross the boundary.
#[no_mangle]
pub extern "C" fn kuma_ios_event(code: i32) {
    let network = (10..=12).contains(&code);
    let unchanged = network && NETWORK.swap(code, Ordering::Relaxed) == code;
    let Some(core) = CORE.get().and_then(Weak::upgrade) else {
        return;
    };
    // Wi-Fi to Wi-Fi can keep the same metering state.
    if network {
        core.network_changed();
    }
    if unchanged {
        return;
    }
    if matches!(code, 10 | 12) {
        core.cancel_prefetch();
    }
    let name = match code {
        1 => "interrupted",
        2 => "resume-allowed",
        3 => "resume-denied",
        4 => {
            // Queue the native pause before notifying the WebView. A failed
            // AVPlayer may already have detached and cannot emit Paused.
            super::native_audio::headphones_removed();
            "headphones-removed"
        }
        5 => "audio-reset",
        6 => {
            super::trim_media(&core);
            "memory-warning"
        }
        10 => "offline",
        11 => "unmetered",
        12 => "metered",
        _ => return,
    };
    core.emit("kuma:ios-playback", name.into());
}

mod comic_folder;
pub(super) use comic_folder::pick_comic_folder;
