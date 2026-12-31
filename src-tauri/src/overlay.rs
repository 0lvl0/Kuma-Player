use serde_json::{json, Value};
use std::sync::Mutex;
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};

#[derive(Default)]
pub struct Overlay(Mutex<Status>);
impl Overlay {
    fn status(&self) -> std::sync::MutexGuard<'_, Status> {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn renderer_failed(&self) {
        *self.status() = Status::default();
    }
}
#[derive(Default)]
struct Status {
    enabled: bool,
    value: Value,
    measured: bool,
}
impl Status {
    fn visible(&self) -> bool {
        self.enabled
            && self.measured
            && self.value["text"]
                .as_str()
                .is_some_and(|s| !s.trim().is_empty())
    }
}
fn show_or_hide(window: &WebviewWindow, visible: bool) -> tauri::Result<()> {
    if visible {
        window.set_always_on_top(true)?;
        if !window.is_visible()? {
            window.show()?;
        }
    } else {
        window.hide()?
    }
    Ok(())
}
fn open(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    if let Some(win) = app.get_webview_window("subtitle") {
        return Ok(win);
    }
    // A new 1x1 window must receive its own first layout, even after an
    // external close. Reset before build so a fast layout is never discarded.
    app.state::<Overlay>().status().measured = false;
    let win = WebviewWindowBuilder::new(app, "subtitle", WebviewUrl::App("subtitle.html".into()))
        .title("Kuma Player · 字幕")
        .inner_size(1., 1.)
        .transparent(true)
        .decorations(false)
        .shadow(false)
        .skip_taskbar(true)
        .visible(false)
        .focused(false)
        .focusable(false)
        .always_on_top(true)
        .visible_on_all_workspaces(true)
        .resizable(false)
        .on_navigation(|url| super::allowed(url, "subtitle"))
        .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
        .build()?;
    if let Some(m) = win.primary_monitor()? {
        let a = m.work_area();
        win.set_position(PhysicalPosition::new(
            a.position.x + (a.size.width as i32) / 2,
            a.position.y + a.size.height as i32 - (60. * m.scale_factor()) as i32 - 1,
        ))?;
    }
    Ok(win)
}
fn fit_axis(
    origin: i32,
    extent: u32,
    margin: i32,
    old: u32,
    position: i32,
    requested: i32,
    centered: bool,
) -> Result<(i32, u32), String> {
    if extent == 0 {
        return Err("显示器工作区暂不可用。".into());
    }
    let size = i64::from(requested).clamp(1, (i64::from(extent) - i64::from(margin)).max(1));
    let delta = i64::from(old) - size;
    let target = i64::from(position) + if centered { delta / 2 } else { delta };
    let start = i64::from(origin);
    let fitted = target.clamp(start, start + i64::from(extent) - size);
    Ok((i32::try_from(fitted).map_err(super::message)?, size as u32))
}

fn resize(w: &WebviewWindow, p: &Value) -> Result<(), String> {
    let scale = w.scale_factor().map_err(super::message)?;
    let size = |key: &str| {
        p[key]
            .as_f64()
            .filter(|n| n.is_finite() && *n > 0. && *n < 50_000.)
            .map(|n| (n * scale).ceil() as i32)
            .ok_or_else(|| "字幕尺寸无效".to_owned())
    };
    let pos = w.outer_position().map_err(super::message)?;
    let old = w.outer_size().map_err(super::message)?;
    let monitor = w
        .current_monitor()
        .map_err(super::message)?
        .ok_or("找不到屏幕")?;
    let area = monitor.work_area();
    let margin = (80. * scale) as i32;
    let (x, width) = fit_axis(
        area.position.x,
        area.size.width,
        margin,
        old.width,
        pos.x,
        size("width")?,
        true,
    )?;
    let (y, height) = fit_axis(
        area.position.y,
        area.size.height,
        margin,
        old.height,
        pos.y,
        size("height")?,
        false,
    )?;
    w.set_size(PhysicalSize::new(width, height))
        .map_err(super::message)?;
    w.set_position(PhysicalPosition::new(x, y))
        .map_err(super::message)
}

pub fn handle(app: &AppHandle, channel: &str, payload: Value) -> Result<Value, String> {
    let state = app.state::<Overlay>();
    match channel {
        "subtitleWindow:show" => {
            let window = open(app).map_err(super::message)?;
            let (visible, data) = {
                let mut status = state.status();
                status.enabled = true;
                (status.visible(), status.value.clone())
            };
            window
                .emit("subtitleOverlay:update", data)
                .map_err(super::message)?;
            show_or_hide(&window, visible).map_err(super::message)?;
            Ok(json!({"visible":true}))
        }
        "subtitleWindow:hide" => {
            state.status().enabled = false;
            if let Some(w) = app.get_webview_window("subtitle") {
                w.hide().map_err(super::message)?;
            }
            Ok(json!({"visible":false}))
        }
        "subtitleWindow:update" => {
            let text = payload["text"].as_str().unwrap_or_default();
            if text.len() > 65536 {
                return Err("单条字幕过长。".into());
            }
            let data = json!({"text":text,"style":payload["style"]});
            let visible = {
                let mut state = state.status();
                if text.trim().is_empty() {
                    state.measured = false;
                }
                state.value = data.clone();
                state.visible()
            };
            if let Some(w) = app.get_webview_window("subtitle") {
                w.emit("subtitleOverlay:update", data)
                    .map_err(super::message)?;
                show_or_hide(&w, visible).map_err(super::message)?;
            }
            Ok(json!({"ok":true}))
        }
        "subtitleOverlay:ready" => Ok(state.status().value.clone()),
        "subtitleOverlay:failed" => {
            // A failed non-focusable window cannot handle a retry. Drop it so
            // the next explicit CC toggle gets a fresh renderer and layout.
            state.renderer_failed();
            if let Some(w) = app.get_webview_window("subtitle") {
                let _ = w.hide();
                w.destroy().map_err(super::message)?;
            }
            Ok(Value::Null)
        }
        "subtitleOverlay:layout" => {
            if let Some(w) = app.get_webview_window("subtitle") {
                resize(&w, &payload)?;
                let visible = {
                    let mut s = state.status();
                    s.measured = true;
                    s.visible()
                };
                show_or_hide(&w, visible).map_err(super::message)?;
            }
            Ok(Value::Null)
        }
        _ => Err("无效的字幕操作。".into()),
    }
}

#[test]
fn failed_overlay_stays_hidden_until_reopened_and_measured() {
    let overlay = Overlay::default();
    *overlay.status() = Status {
        enabled: true,
        measured: true,
        value: json!({"text":"old"}),
    };
    assert!(overlay.status().visible());
    overlay.renderer_failed();
    let mut status = overlay.status();
    assert!(status.value.is_null());
    assert!(!status.enabled);
    status.value = json!({"text":"new"});
    status.enabled = true;
    assert!(!status.visible());
    status.measured = true;
    assert!(status.visible());
}

#[test]
fn empty_and_negative_monitor_bounds_never_invert_the_clamp() {
    assert!(fit_axis(0, 0, 80, 1, 0, 100, true).is_err());
    assert_eq!(
        fit_axis(-1920, 1920, 80, 200, -250, 400, true).unwrap(),
        (-400, 400)
    );
    assert_eq!(
        fit_axis(12, 1, 80, 200, i32::MAX, 400, false).unwrap(),
        (12, 1)
    );
    assert_eq!(
        fit_axis(0, 800, 80, 150, 400, 50, false).unwrap(),
        (500, 50)
    );
}
