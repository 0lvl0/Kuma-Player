use super::{reveal, Core};
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager, Theme,
};

static READY: AtomicBool = AtomicBool::new(false);

pub fn sync(app: &AppHandle, core: &Core) -> tauri::Result<()> {
    let enabled = core.setting("app.closeToTray") == true;
    let result = configure(app, enabled, super::theme(core));
    READY.store(enabled && result.is_ok(), Ordering::Release);
    result
}

pub fn hide_on_close(window: &tauri::WebviewWindow) -> bool {
    if !READY.load(Ordering::Acquire)
        || window.app_handle().tray_by_id("player").is_none()
        || window.hide().is_err()
    {
        return false;
    }
    #[cfg(not(feature = "smoke"))]
    {
        static NOTIFIED: AtomicBool = AtomicBool::new(false);
        if !NOTIFIED.swap(true, Ordering::Relaxed) {
            // Notifications can be disabled by Windows. Hiding still succeeds.
            let _ = notify(window.app_handle());
        }
    }
    true
}

#[cfg(not(feature = "smoke"))]
fn notify(app: &AppHandle) -> windows::core::Result<()> {
    use windows::{
        core::HSTRING,
        Data::Xml::Dom::XmlDocument,
        UI::Notifications::{ToastNotification, ToastNotificationManager},
    };
    let xml = XmlDocument::new()?;
    xml.LoadXml(&HSTRING::from(concat!(
        r#"<toast><visual><binding template="ToastGeneric">"#,
        "<text>Kuma Player</text>",
        "<text>已隐藏到系统托盘。双击图标恢复窗口，右键可选择退出。</text>",
        r#"</binding></visual><audio silent="true"/></toast>"#
    )))?;
    let toast = ToastNotification::CreateToastNotification(&xml)?;
    let notifier = ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(
        app.config().identifier.as_str(),
    ))?;
    notifier.Show(&toast)
}

fn configure(app: &AppHandle, enabled: bool, preference: Option<Theme>) -> tauri::Result<()> {
    let dark = preference.or_else(|| app.get_webview_window("main").and_then(|w| w.theme().ok()))
        == Some(Theme::Dark);
    let icon = if dark {
        tauri::image::Image::from_bytes(include_bytes!("../../build/icon-dark.png"))?
    } else if let Some(default) = app.default_window_icon() {
        default.clone()
    } else {
        tauri::image::Image::from_bytes(include_bytes!("../icons/icon.png"))?
    };
    if let Some(win) = app.get_webview_window("main") {
        win.set_icon(icon.clone())?;
    }
    if let Some(tray) = app.tray_by_id("player") {
        tray.set_icon(Some(icon))?;
        tray.set_visible(enabled)?;
        return Ok(());
    }
    if !enabled {
        return Ok(());
    }
    let open = MenuItem::with_id(app, "show", "显示主窗口", true, None::<&str>)?;
    let exit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &exit])?;
    TrayIconBuilder::with_id("player")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .tooltip("Kuma Player")
        .icon(icon)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => reveal(app),
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if matches!(
                event,
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                } | TrayIconEvent::DoubleClick {
                    button: MouseButton::Left,
                    ..
                }
            ) {
                reveal(tray.app_handle())
            }
        })
        .build(app)?;
    Ok(())
}
