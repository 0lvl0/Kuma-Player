use super::*;
use std::path::PathBuf;
use tauri_plugin_dialog::{FileAccessMode, PickerMode};

pub fn window(builder: WebviewWindowBuilder<'_, tauri::Wry, tauri::App>) -> tauri::Result<()> {
    builder
        .initialization_script(format!(
            "window.__KUMA_PLATFORM__ = '{}';",
            std::env::consts::OS
        ))
        .on_navigation(|url| allowed(url, "main"))
        .build()?;
    Ok(())
}

fn selected_name(file: &tauri_plugin_dialog::FilePath) -> Result<PathBuf, String> {
    #[cfg(target_os = "android")]
    let name = crate::android::display_name(file)?;
    #[cfg(target_os = "ios")]
    let name = file
        .clone()
        .into_path()
        .map_err(message)?
        .file_name()
        .ok_or("文件名无效。")?
        .to_owned();
    Ok(PathBuf::from(name))
}

fn selected_source(
    file: tauri_plugin_dialog::FilePath,
    _destination: &std::path::Path,
) -> Result<Option<std::fs::File>, String> {
    #[cfg(target_os = "android")]
    return crate::android::open(&file).map(Some);
    #[cfg(target_os = "ios")]
    import_files::picker_source(
        &file.into_path().map_err(message)?,
        _destination,
        std::env::var_os("HOME").map(PathBuf::from).as_deref(),
    )
}

// A second picker must not replace the first callback on either platform.
pub(super) static PICKER: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub async fn import(
    window: &WebviewWindow,
    core: &Arc<Core>,
    payload: &Value,
) -> Result<Value, String> {
    let _guard = PICKER.try_lock().map_err(|_| "请等待上一次导入完成。")?;
    let cancelled = || json!({"cancelled":true,"rootPath":null,"works":[],"unclassifiedPaths":[]});
    if payload["importMode"] == "folder" {
        let Some(copy) = comic_import::pick_audio_folder(window, core.clone()).await? else {
            return Ok(cancelled());
        };
        return tokio::spawn(copy.finish()).await.map_err(message)?;
    }
    let title = payload["importTitle"].as_str().map(str::to_owned);
    let picker = window
        .app_handle()
        .dialog()
        .file()
        .set_picker_mode(PickerMode::Document)
        .set_file_access_mode(FileAccessMode::Copy);
    // Provider downloads and the iOS picker copy belong to the system. Don't
    // advertise scan controls until the selected handles are ours.
    let chosen = tokio::task::spawn_blocking(move || picker.blocking_pick_files())
        .await
        .map_err(message)?;
    let Some(files) = chosen.filter(|files| !files.is_empty()) else {
        return Ok(cancelled());
    };
    library::import_files(core, files, title, selected_name, selected_source).await
}
