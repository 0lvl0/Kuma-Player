// The legacy one-shot flag accepts a private, user-owned file on Unix.
// Never put a token in a CLI argument or an error message.
use kuma_core::Core;
use std::sync::Arc;
use tauri_plugin_dialog::DialogExt;

pub fn read_args(app: &tauri::AppHandle, core: Arc<Core>) {
    let args: Vec<_> = std::env::args_os()
        .skip(1)
        .filter_map(|a| a.into_string().ok())
        .filter(|a| a == "--import-nas-config" || a.starts_with("--import-nas-config="))
        .collect();
    if args.is_empty() {
        return;
    }
    #[cfg(unix)]
    if args.len() == 1
        && args[0]
            .strip_prefix("--import-nas-config=")
            .is_some_and(|path| consume(&core, path).is_ok())
    {
        return;
    }
    #[cfg(not(unix))]
    let _ = core;
    app.dialog()
        .message("无法导入 NAS 配置。请检查文件格式、权限和系统安全存储。")
        .title("Kuma Player")
        .show(|_| {});
}

#[cfg(unix)]
fn consume(core: &Core, path: &str) -> Result<(), ()> {
    use serde_json::Value;
    use std::{
        fs::{self, OpenOptions},
        io::Read,
        os::unix::fs::{MetadataExt, OpenOptionsExt},
        path::Path,
    };
    let path = Path::new(path);
    if !path.is_absolute() {
        return Err(());
    }
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .map_err(|_| ())?;
    let meta = file.metadata().map_err(|_| ())?;
    // SAFETY: geteuid has no pointer arguments and does not mutate process state.
    if !meta.is_file()
        || meta.nlink() != 1
        || meta.mode() & 0o7777 != 0o600
        || meta.uid() != unsafe { libc::geteuid() }
        || meta.len() > 65536
    {
        return Err(());
    }
    let mut bytes = Vec::new();
    file.take(65537).read_to_end(&mut bytes).map_err(|_| ())?;
    if bytes.len() as u64 != meta.len() {
        return Err(());
    }
    let v: Value = serde_json::from_slice(&bytes).map_err(|_| ())?;
    if v.as_object().is_none_or(|o| o.len() != 2)
        || ["serviceUrl", "token"]
            .iter()
            .any(|k| v[*k].as_str().is_none_or(|s| s.trim().is_empty()))
    {
        return Err(());
    }
    let unchanged = || {
        fs::symlink_metadata(path).is_ok_and(|s| {
            s.is_file()
                && s.nlink() == 1
                && s.ino() == meta.ino()
                && s.dev() == meta.dev()
                && s.mtime() == meta.mtime()
                && s.mtime_nsec() == meta.mtime_nsec()
                && s.len() == meta.len()
                && s.mode() == meta.mode()
        })
    };
    if !unchanged() {
        return Err(());
    }
    let old = core.secret("nasDownload.profiles").map_err(|_| ())?;
    kuma_core::services::import_nas(core, &v).map_err(|_| ())?;
    if !unchanged() || fs::remove_file(path).is_err() {
        if let Some(previous) = old {
            core.set_secret("nasDownload.profiles", &previous)
                .map_err(|_| ())?;
        } else {
            core.remove_secret("nasDownload.profiles").map_err(|_| ())?;
        }
        return Err(());
    }
    Ok(())
}
