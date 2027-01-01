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

#[cfg(all(unix, test))]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::{symlink, PermissionsExt};
    use std::path::Path;

    const VALID: &str = r#"{"serviceUrl":"http://127.0.0.1:8092","token":"test-only"}"#;

    fn write_config(path: &Path, data: &str, mode: u32) {
        fs::write(path, data).unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(mode)).unwrap();
    }

    #[test]
    fn imports_only_the_selected_private_file() {
        let dir = tempfile::tempdir().unwrap();
        let core = Core::open(dir.path().join("profile")).unwrap();
        let file = dir.path().join("selected.json");
        let sibling = dir.path().join("other.json");
        write_config(&file, VALID, 0o600);
        write_config(&sibling, VALID, 0o600);
        consume(&core, file.to_str().unwrap()).unwrap();
        assert!(!file.exists());
        assert_eq!(fs::read_to_string(sibling).unwrap(), VALID);
        let saved = core.secret("nasDownload.profiles").unwrap().unwrap();
        let profiles: serde_json::Value = serde_json::from_str(&saved).unwrap();
        assert_eq!(profiles["active"], "http://127.0.0.1:8092");
    }

    #[test]
    fn interrupted_import_keeps_the_pending_file_for_retry() {
        use std::sync::atomic::{AtomicBool, Ordering};
        let dir = tempfile::tempdir().unwrap();
        let selected = dir.path().join("selected.json");
        let newer = dir.path().join("newer.json");
        let replacement = VALID.replace("8092", "8093");
        write_config(&selected, VALID, 0o600);
        write_config(&newer, &replacement, 0o600);
        let first = AtomicBool::new(true);
        let pending = selected.clone();
        let core = Core::with_key_source(dir.path().join("profile"), move || {
            if first.swap(false, Ordering::Relaxed) {
                return Err("模拟安全存储不可用".into());
            }
            // A newer selection replaces the file while the vault is opening.
            fs::rename(&newer, &pending).unwrap();
            Ok([7; 32])
        })
        .unwrap();
        let path = selected.to_str().unwrap();
        assert!(consume(&core, path).is_err());
        assert_eq!(fs::read_to_string(path).unwrap(), VALID);
        assert!(consume(&core, path).is_err());
        assert_eq!(fs::read_to_string(path).unwrap(), replacement);
        assert!(!core.has_secret("nasDownload.profiles").unwrap());
        consume(&core, path).unwrap();
        assert!(!selected.exists());
        let saved = core.secret("nasDownload.profiles").unwrap().unwrap();
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&saved).unwrap()["active"],
            "http://127.0.0.1:8093"
        );
    }

    #[test]
    fn invalid_or_shared_input_does_not_replace_the_profile_or_remove_files() {
        let dir = tempfile::tempdir().unwrap();
        let core = Core::open(dir.path().join("profile")).unwrap();
        let file = dir.path().join("selected.json");
        write_config(&file, VALID, 0o600);
        consume(&core, file.to_str().unwrap()).unwrap();
        let before = core.secret("nasDownload.profiles").unwrap();
        let rejected = |path: &Path| {
            assert!(consume(&core, path.to_str().unwrap()).is_err());
            assert!(path.exists());
            assert_eq!(core.secret("nasDownload.profiles").unwrap(), before);
        };
        let other = VALID.replace("8092", "8093");
        write_config(&file, &other, 0o644);
        rejected(&file);
        write_config(&file, &other.replace('}', r#","extra":true}"#), 0o600);
        rejected(&file);
        write_config(&file, &other, 0o600);
        let link = dir.path().join("link.json");
        symlink(&file, &link).unwrap();
        rejected(&link);
        fs::hard_link(&file, dir.path().join("second-name.json")).unwrap();
        rejected(&file);
        assert_eq!(fs::read_to_string(file).unwrap(), other);
    }
}
