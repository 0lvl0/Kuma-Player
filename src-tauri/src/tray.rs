use super::{reveal, Core};
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{
    image::Image,
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager, Theme,
};

static READY: AtomicBool = AtomicBool::new(false);
// Also covers a rollback while the old tray icon is being restored. The
// window event loop may only try this lock, never wait on a native operation.
pub static PREFERENCE_WRITE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
const TOOLTIP: &str = "Kuma Player";

pub fn sync(app: &AppHandle, core: &Core) -> tauri::Result<()> {
    let enabled = core.setting("app.closeToTray") == true;
    if !enabled {
        READY.store(false, Ordering::Release);
    }
    // Only initial creation needs a new icon. An existing tray can keep its old one.
    let result = if let Some(tray) = app.tray_by_id("player") {
        tray.set_visible(enabled)
    } else {
        let icon = update_window_icon(app, core);
        if enabled {
            icon.and_then(|icon| create(app, icon))
        } else {
            Ok(())
        }
    };
    READY.store(enabled && result.is_ok(), Ordering::Release);
    result
}

fn can_restore(app: &AppHandle) -> bool {
    READY.load(Ordering::Acquire)
        && app.tray_by_id("player").is_some_and(|tray| {
            // A Tauri handle can outlive Explorer. Overflow icons may lack a
            // rectangle, so confirm shell registration by reapplying the tooltip.
            matches!(tray.rect(), Ok(Some(_))) || tray.set_tooltip(Some(TOOLTIP)).is_ok()
        })
}

pub fn hide_on_close(window: &tauri::WebviewWindow) -> bool {
    if !can_restore(window.app_handle()) || window.hide().is_err() {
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

pub fn refresh_icons(app: &AppHandle, core: &Core) {
    if let Ok(icon) = update_window_icon(app, core) {
        if let Some(tray) = app.tray_by_id("player") {
            let _ = tray.set_icon(Some(icon));
        }
    }
}

fn update_window_icon<'a>(app: &'a AppHandle, core: &Core) -> tauri::Result<Image<'a>> {
    let window = app.get_webview_window("main");
    let dark = super::theme(core).or_else(|| window.as_ref().and_then(|w| w.theme().ok()))
        == Some(Theme::Dark);
    let icon = if dark {
        Image::from_bytes(include_bytes!("../../build/icon-dark.png"))?
    } else if let Some(default) = app.default_window_icon() {
        default.clone()
    } else {
        Image::from_bytes(include_bytes!("../icons/icon.png"))?
    };
    if let Some(win) = window {
        let _ = win.set_icon(icon.clone());
    }
    Ok(icon)
}

fn create(app: &AppHandle, icon: Image<'_>) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "show", "显示主窗口", true, None::<&str>)?;
    let exit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &exit])?;
    TrayIconBuilder::with_id("player")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .tooltip(TOOLTIP)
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
