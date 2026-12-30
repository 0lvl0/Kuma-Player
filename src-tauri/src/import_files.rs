use std::{fs::File, io::ErrorKind, path::Path};

pub(super) fn destination(path: &Path) -> Result<File, String> {
    File::create_new(path).map_err(|e| match e.kind() {
        ErrorKind::AlreadyExists => "所选文件中有重名文件，请分批导入或先重命名。".to_owned(),
        _ => e.to_string(),
    })
}

#[cfg(any(target_os = "ios", test))]
pub(super) fn import_copy(source: &Path, target: &Path, home: Option<&Path>) -> Result<(), String> {
    use std::fs;
    let mut output = destination(target)?;
    let meta = fs::symlink_metadata(source).map_err(super::message)?;
    if !meta.is_file() {
        return Err("请选择普通媒体文件。".into());
    }
    let local_copy = home
        .and_then(|path| path.canonicalize().ok())
        .is_some_and(|home| {
            let Ok(path) = source.canonicalize() else {
                return false;
            };
            path.starts_with(home.join("tmp")) || path.starts_with(home.join("Documents/Inbox"))
        });
    // UIDocumentPicker runs in asCopy mode. Only move a verified, private
    // import copy onto the empty file we just reserved. Never move a provider
    // path or an original selected from the app's own Documents folder.
    if local_copy && fs::rename(source, target).is_ok() {
        return Ok(());
    }
    let mut input = File::open(source).map_err(super::message)?;
    std::io::copy(&mut input, &mut output).map_err(super::message)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_disposable_picker_copies_move_and_names_never_overwrite() {
        let temp =
            std::env::temp_dir().join(format!("kuma-import-{:032x}", rand::random::<u128>()));
        let documents = temp.join("Documents");
        let copied = documents.join("Inbox");
        std::fs::create_dir_all(&copied).unwrap();
        let file = copied.join("a.wav");
        let target = temp.join("a.wav");
        std::fs::write(&file, b"first").unwrap();
        import_copy(&file, &target, Some(&temp)).unwrap();
        // The iOS path uses Unix rename semantics. Windows may fall back to
        // copying when the target reservation is still open.
        #[cfg(unix)]
        assert!(!file.exists());
        let original = documents.join("a.wav");
        std::fs::write(&original, b"second").unwrap();
        assert!(import_copy(&original, &target, Some(&temp))
            .unwrap_err()
            .contains("重名"));
        assert_eq!(std::fs::read(&target).unwrap(), b"first");
        import_copy(&original, &temp.join("b.wav"), Some(&temp)).unwrap();
        assert_eq!(std::fs::read(original).unwrap(), b"second");
        std::fs::remove_dir_all(temp).unwrap();
    }
}
