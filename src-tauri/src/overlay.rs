use serde_json::{json, Value};
use std::sync::Mutex;
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};

#[derive(Default)]
pub struct Overlay {
    state: Mutex<Status>,
    window_ops: tokio::sync::Mutex<()>,
}
impl Overlay {
    fn status(&self) -> std::sync::MutexGuard<'_, Status> {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn renderer_failed(&self) {
        let mut state = self.status();
        state.enabled = false;
        state.measured = false;
        state.value = Value::Null;
    }
}
#[derive(Default)]
struct Status {
    intent: u64,
    revision: u64,
    enabled: bool,
    value: Value,
    measured: bool,
}
impl Status {
    fn order(&self, payload: &Value) -> u64 {
        payload["intent"]
            .as_u64()
            .unwrap_or_else(|| self.intent.max(self.revision).saturating_add(1))
    }

    fn update(&mut self, next: u64, frame: &Value) -> Result<bool, String> {
        if next <= self.intent || next <= self.revision {
            return Ok(false);
        }
        let text = frame["text"].as_str().unwrap_or_default();
        if text.len() > 65536 {
            return Err("单条字幕过长。".into());
        }
        if text.trim().is_empty() {
            self.measured = false;
        }
        self.revision = next;
        self.value = json!({"text":text,"style":frame["style"]});
        Ok(true)
    }

    fn request(&mut self, show: bool, payload: &Value) -> Result<bool, String> {
        let next = self.order(payload);
        if next <= self.intent {
            return Ok(false);
        }
        if show {
            // A seek made while opening may already have supplied a newer line.
            if let Some(frame) = payload.get("frame") {
                self.update(next, frame)?;
            }
            self.measured = false;
        }
        self.intent = next;
        self.enabled = show;
        Ok(true)
    }

    fn render(&self) -> Value {
        let mut value = self.value.clone();
        value["session"] = json!(self.intent);
        value
    }

    fn accepts_layout(&self, layout: &Value) -> bool {
        self.enabled && layout["session"].as_u64() == Some(self.intent)
    }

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
    // A display can disappear between creating the WebView and the first fit.
    // Keep the hidden window available for layout retries in that case.
    if let Some(m) = win.primary_monitor().ok().flatten() {
        let a = m.work_area();
        let _ = win.set_position(PhysicalPosition::new(
            a.position.x + (a.size.width as i32) / 2,
            a.position.y + a.size.height as i32 - (60. * m.scale_factor()) as i32 - 1,
        ));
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
        .or_else(|| w.primary_monitor().ok().flatten())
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

pub async fn handle(app: &AppHandle, channel: &str, payload: Value) -> Result<Value, String> {
    let state = app.state::<Overlay>();
    if channel == "subtitleOverlay:ready" {
        let status = state.status();
        return Ok(if status.enabled {
            status.render()
        } else {
            json!({"text":""})
        });
    }
    // Record a close immediately, even while the first window is being built
    // or positioned. Serialize native operations, never the user's intent.
    if matches!(channel, "subtitleWindow:show" | "subtitleWindow:hide") {
        let mut status = state.status();
        if !status.request(channel == "subtitleWindow:show", &payload)? {
            return Ok(json!({"visible":status.enabled}));
        }
    } else if channel == "subtitleWindow:update" {
        let mut status = state.status();
        let next = status.order(&payload);
        if !status.update(next, payload.get("frame").unwrap_or(&payload))? || !status.enabled {
            return Ok(json!({"ok":true}));
        }
    }
    let _window = state.window_ops.lock().await;
    match channel {
        "subtitleWindow:show" => {
            if !state.status().enabled {
                return Ok(json!({"visible":false}));
            }
            let window = open(app).map_err(super::message)?;
            let (visible, data) = {
                let status = state.status();
                if !status.enabled {
                    return Ok(json!({"visible":false}));
                }
                (status.visible(), status.render())
            };
            window
                .emit("subtitleOverlay:update", data)
                .map_err(super::message)?;
            show_or_hide(&window, visible).map_err(super::message)?;
            Ok(json!({"visible":true}))
        }
        "subtitleWindow:hide" => {
            if state.status().enabled {
                return Ok(json!({"visible":true}));
            }
            if let Some(w) = app.get_webview_window("subtitle") {
                w.hide().map_err(super::message)?;
                // Stop pending layout retries but keep the WebView for reuse.
                let _ = w.emit("subtitleOverlay:update", json!({"text":""}));
            }
            Ok(json!({"visible":false}))
        }
        "subtitleWindow:update" => {
            let (visible, data) = {
                let status = state.status();
                if !status.enabled {
                    return Ok(json!({"ok":true}));
                }
                (status.visible(), status.render())
            };
            if let Some(w) = app.get_webview_window("subtitle") {
                w.emit("subtitleOverlay:update", data)
                    .map_err(super::message)?;
                show_or_hide(&w, visible).map_err(super::message)?;
            }
            Ok(json!({"ok":true}))
        }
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
            if !state.status().accepts_layout(&payload) {
                return Ok(Value::Null);
            }
            if let Some(w) = app.get_webview_window("subtitle") {
                resize(&w, &payload)?;
                let visible = {
                    let mut s = state.status();
                    if !s.accepts_layout(&payload) {
                        return Ok(Value::Null);
                    }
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
        intent: 1,
        revision: 1,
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
fn close_wins_during_open_and_after_late_layout() {
    let mut status = Status {
        value: json!({"text":"paused"}),
        ..Status::default()
    };
    assert!(status.request(true, &json!({"intent":1})).unwrap());
    assert!(status.request(false, &json!({"intent":2})).unwrap());
    status.measured = true;
    assert!(!status.visible());
    assert!(!status.request(true, &json!({"intent":1})).unwrap());
    assert!(!status.visible());
    assert!(status.request(true, &json!({"intent":3})).unwrap());
    assert!(!status.request(false, &json!({"intent":2})).unwrap());
    assert!(!status.visible());
    assert!(!status.accepts_layout(&json!({"session":1})));
    assert!(status.accepts_layout(&json!({"session":3})));
    status.measured = true;
    assert!(status.visible());
}

#[test]
fn show_carries_current_line_and_late_seeks_cannot_replace_it() {
    let mut status = Status::default();
    assert!(status.update(1, &json!({"text":"previous"})).unwrap());
    let show = json!({"intent":3, "frame":{"text":"paused"}});
    assert!(status.request(true, &show).unwrap());
    assert!(!status.update(2, &json!({"text":"late"})).unwrap());
    assert_eq!(status.render()["text"], "paused");
    assert!(status.update(5, &json!({"text":"latest seek"})).unwrap());
    assert!(!status.update(4, &json!({"text":"late seek"})).unwrap());
    assert_eq!(status.render()["text"], "latest seek");
    assert!(status.request(false, &json!({"intent":6})).unwrap());
    assert!(status.update(9, &json!({"text":"after reopen"})).unwrap());
    assert!(status
        .request(true, &json!({"intent":8,"frame":{"text":"opening"}}))
        .unwrap());
    assert_eq!(status.render()["text"], "after reopen");
    assert_eq!(status.render()["session"], 8);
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
