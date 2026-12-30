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

fn copy_selection(
    storage: PathBuf,
    selected: Vec<tauri_plugin_dialog::FilePath>,
) -> Result<(PathBuf, Vec<PathBuf>), String> {
    let mut files = Vec::with_capacity(selected.len());
    let mut names = std::collections::HashSet::new();
    for file in selected {
        #[cfg(target_os = "android")]
        let name = crate::android::display_name(&file)?;
        #[cfg(target_os = "ios")]
        let name = file
            .clone()
            .into_path()
            .map_err(message)?
            .file_name()
            .ok_or("文件名无效。")?
            .to_owned();
        let name = PathBuf::from(name);
        if name.file_name() != Some(name.as_os_str()) {
            return Err("文件名无效。".to_owned());
        }
        if library::classify(&name).is_some() {
            if !names.insert(name.clone()) {
                return Err("所选文件中有重名文件，请分批导入或先重命名。".into());
            }
            files.push((name, file));
        }
    }
    let name = files
        .iter()
        .find(|(name, _)| matches!(library::classify(name), Some("audio" | "video")))
        .and_then(|(p, _)| p.file_stem())
        .filter(|name| *name != "." && *name != "..")
        .ok_or("请选择音频或视频，可以同时选择封面和字幕。")?;
    std::fs::create_dir_all(&storage).map_err(message)?;
    let batch = storage.join(format!("{:032x}", rand::random::<u128>()));
    std::fs::create_dir(&batch).map_err(message)?;
    let work = batch.join(name);
    let result = (|| {
        std::fs::create_dir(&work).map_err(message)?;
        for (name, file) in files {
            let destination = work.join(name);
            #[cfg(target_os = "android")]
            {
                let mut from = crate::android::open(&file)?;
                let mut to = import_files::destination(&destination)?;
                std::io::copy(&mut from, &mut to).map_err(message)?;
            }
            #[cfg(target_os = "ios")]
            import_files::import_copy(
                &file.into_path().map_err(message)?,
                &destination,
                std::env::var_os("HOME").map(PathBuf::from).as_deref(),
            )?;
        }
        Ok((work, names.into_iter().collect()))
    })();
    if result.is_err() {
        let _ = std::fs::remove_dir_all(batch);
    }
    result
}

pub async fn import(app: &AppHandle, core: &Arc<Core>) -> Result<Value, String> {
    let picker = app
        .dialog()
        .file()
        .set_picker_mode(PickerMode::Document)
        .set_file_access_mode(FileAccessMode::Copy);
    let storage = core.data_dir.join("imports");
    let chosen = tokio::task::spawn_blocking(move || {
        picker
            .blocking_pick_files()
            .filter(|files| !files.is_empty())
            .map(|files| copy_selection(storage, files))
            .transpose()
    })
    .await
    .map_err(message)??;
    let Some((path, files)) = chosen else {
        return Ok(json!({"cancelled":true,"rootPath":null,"works":[],"unclassifiedPaths":[]}));
    };
    let previous = core.setting("library.rootPath");
    let result = async {
        library::allow_scan(core, &path)?;
        core.dispatch(
            "library:scan",
            json!({"rootPath":path,"rootType":"local","workDirectoryDepth":0}),
        )
        .await
    }
    .await;
    if result.is_err() {
        let owner = core.clone();
        let _ = tokio::task::spawn_blocking(move || {
            if let Err(e) = library::discard_failed_import(&owner, &path, &files, &previous) {
                eprintln!("导入未完成，暂存文件已保留。{e}");
            }
        })
        .await;
    }
    result
}
