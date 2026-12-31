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

pub async fn import(app: &AppHandle, core: &Arc<Core>) -> Result<Value, String> {
    let picker = app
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
        return Ok(json!({"cancelled":true,"rootPath":null,"works":[],"unclassifiedPaths":[]}));
    };
    library::import_files(core, files, selected_name, selected_source).await
}
